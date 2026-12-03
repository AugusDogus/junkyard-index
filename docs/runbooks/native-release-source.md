# Native release source

The hosted stack entry is `edge/apps/hosted/cloud/alchemy.run.ts`. Its site graph is in `alchemy.parallel.ts`, with database, site assets, telemetry and ingress in their existing split definitions. The stack name `junkyard-index-rewrite`, stage `parallel` and logical resource IDs are unchanged.

## Serving pins

These pins describe the captured private deployment at the listed revisions. Re-read provider versions and deployment assignments before relying on a pin for an operation.

| Resource | Source | Deployed version or setting |
| --- | --- | --- |
| Api | `d92a6b501ff3fa5243e7b8ad457d72ea6f0b94bf` ([#746](https://github.com/AugusDogus/junkyard-index/pull/746)) | `3de24579-de79-4e79-9a63-cd032f49d897`, `junkyard-index-rewrite-api-parallel-cyjpvtea7bqn7ohh` |
| Marketing | Same #746 source | `d02a4ff1-b526-4b9a-a20d-69b751fd16eb`, `junkyard-index-rewrite-marketiyjk5vy26bvktdysnj7xiotj5` |
| Api with source pauses | `9f6805a488c0e3c4fead40215e4b6f1b4687397a` | `e360a3c3-659d-4e3c-9e76-b9435a7674ba`, manifest `ApiSourcePause.json` |
| Marketing pricing overlay | `9a8c9de95bde8c6aedc7398305542b39fafd8441` ([#762](https://github.com/AugusDogus/junkyard-index/pull/762)) | `7953fc74-5526-4c24-a717-88897de6f233`, manifest `MarketingPricing.json` |
| Status routes | `f8db6cee5d91c91a4607650499ddec52635cd78d` ([#717](https://github.com/AugusDogus/junkyard-index/pull/717)), included in the #746 pair | API and Marketing, with no separate status Worker |
| VinplusPublisher before cron startup repair | `53a558ab463fbccd8b529951b74602c03c77781b` ([#735](https://github.com/AugusDogus/junkyard-index/pull/735)) | `675bb065-ab7a-4ace-8899-52970137f839`, `junkyard-index-vinplus-publisher`, `35 * * * *` |
| VinplusPublisher with cron startup repair | `3fe2158f45162037186f840ca15e7fc8fca06b29` ([#766](https://github.com/AugusDogus/junkyard-index/pull/766)) | `f6ae0e4f-2bcc-443f-8418-4bd5c9754719`, existing `35 * * * *` |
| SourcePauseMirror | `130f56dd07286161dee7584a7fcef8c7ef9aa284` | `d921e2be-21f0-45b1-9f37-b6a91c1db1c1`, `junkyard-index-source-pause-mirror`, `*/5 * * * *` |
| Crawler | Source `c386840d10e153aa6b20c5602c2d547b9cf0193a`, deployment adapter `5f4fc7af9485187f54074ab3392da2a755bc0e6c` | `6e01fe36-7f9c-42d4-9be8-67b7b5f9e8d1`, entry SHA-256 `3dc9509ac44cb03a797de14a61bf3c7dd6d1eebfb00e6c53c38c9effb6f2e335` |
| CrawlBudget | `3c6ab0f97d75d596b26fe1901e0db39d14ddfdb2` (Hollander streaming receiver) | `eda40bfe-0ca1-47d0-9759-23ffbd096152`, captured 2026-12-03 00:17 UTC |
| CrawlBudget with Pick Your Part ledger | `0b52a01d88cceabb259c7952720f83c88799806c` | `f6743428-e201-4110-b762-9da5ee684e6b`, manifest `CrawlBudgetPyp.json` |
| Postgres | Serving journal through `dae121f486107269f52151ebf6ba795808269f5e` | Readback confirmed IDs 1–41, including `39_pyp_crawl_ledger`, `40_source_pause` and `41_partsgalore_day`. |

The pinned API exposes the serving guest search contract. The current #746 head retains the staged account-aware search and filter routes, including an Account service binding. Its API bundle intentionally fails the serving API checksum. The later source-pause release adds source pause truth to status and checks crawl admission for new Bristol runs. The integration includes those guards and preserves the staged API shape.

The subsequent #762 pricing overlay added a 14-asset closure with SHA-256 `e48eae1a1909e6f5c8de8539a12622c55fa22b0929832c37a48a813725217459` and sealed pricing HTML SHA-256 `f50aee4d23a20f3b502880ce783899bcda8fb39467ae3e7ba57463441471e56d`. The #746 release also checked the prior and candidate static asset trees. It overlaid the served yard shell, added a compiled CSS asset and preserved unrelated bytes. Reproducing the whole asset tree requires the retained sealed incumbent tree and matching Killeen assets. The Worker module checks cover JavaScript and source maps.

## Rebuild the serving modules

Use Bun 1.4.4, the frozen lockfile and a clean detached worktree at the serving source. Copy only the release build scripts into its hosted scripts directory to use the verifier from this branch. Run these commands from the integration checkout.

```sh
source_checkout=$(mktemp -d)
release_output=$(mktemp -d)
proof_dir="$PWD/edge/apps/hosted/cloud"
git worktree add --detach "$source_checkout" d92a6b501ff3fa5243e7b8ad457d72ea6f0b94bf
bun install --cwd "$source_checkout/edge" --frozen-lockfile
cp "$proof_dir/scripts/build-native-worker.ts" "$proof_dir/scripts/native-worker-modules.ts" \
  "$source_checkout/edge/apps/hosted/cloud/scripts/"
for worker in Api Marketing; do
  (
    cd "$source_checkout/edge/apps/hosted/cloud"
    bun scripts/build-native-worker.ts "$worker" "$release_output/$worker"
  )
  (
    cd "$proof_dir"
    bun run check:native-worker "release/parallel/$worker.json" "$release_output/$worker"
  )
done
git worktree remove --force "$source_checkout"
rm -r "$release_output"
```

Repeat the API build at the source-pause revision and use `ApiSourcePause.json` as the expected manifest to reproduce that version. Use `CrawlBudget.json` for the captured Hollander receiver and `SourcePauseMirror.json` for the source-pause mirror, each at its listed revision. The mirror deploys from its own stack and was sealed with the shared site build context recorded in the builder.

The verifier checks the effective compatibility date and ordered flags, Alchemy bundle hash, entry point and the complete set of module names, byte lengths and SHA-256 hashes. The expected manifests in `release/parallel` hold only these fields.

For a captured plain Alchemy plan from the selected source, stage and target, verify the full summary and the exact resource actions from `edge/apps/hosted/cloud`. The final #746 API and Marketing plans each reported `no changes`. The forward Marketing plan reported three updates and one binding creation.

```sh
bun run check:native-plan plan.log 'no changes'
bun run check:native-plan forward-plan.log '3 to update, 1 binding changes' \
  '[DashboardAssetPublication] update' '[Marketing] update' \
  '[Marketing/JUNKYARD_KILLEEN_READ_GRANT] create' '[Site] update'
```

## Acquisition publisher receipts

These four independent Workers had no public routes, workers.dev access or Cloudflare cron in the verified deployment receipts. Their existing Alchemy entrypoints are `alchemy.calton.ts`, `alchemy.pratt.ts`, `alchemy.northwest.ts` and `alchemy.single-catalog.ts`. Each keeps its original stack and Workflow IDs and references the shared R2 and Hyperdrive resources.

For an unchanged wiring proof, use the sealed artifacts from the recorded source releases and the matching `JUNKYARD_*_PUBLISHER_ARTIFACT_DIR` settings. With the current state snapshot and those exact artifacts, all four scoped `parallel` plans reported no changes. The merged source rebuilds each Worker. Its shared source-census policy includes the other publishers and the site's current inventory code, so compare merged artifacts separately before any release.

| Publisher | Worker | Source | Version | Runtime SHA-256 |
| --- | --- | --- | --- | --- |
| Calton | `junkyard-index-calton-publisher` | `fa16a9ca40075b4d2065162e4b8f294047ae4cec` ([#725](https://github.com/AugusDogus/junkyard-index/pull/725)) | `14ab9fc4-105f-4f1e-9357-62e26cb6f745` | `8059729712bc6a79e764d03da00c067e5ce6f31cf3e7ec6359922a0173104b66` |
| Pratt | `junkyard-index-pratt-publisher` | `042d290414739aeb8bab46d1abc866b353114de1` ([#733](https://github.com/AugusDogus/junkyard-index/pull/733)) | `9004062f-d9f7-4f97-a32a-f5853487c551` | `f27ed69c7555c47be70f29a3c73c2a1dec2c31b62c039479ae091885b12edc71` |
| Northwest | `junkyard-index-northwest-publisher` | `c1c8f8f267080968843f9d4068d6d7a2e7c515dc` ([#736](https://github.com/AugusDogus/junkyard-index/pull/736)) | `46e5c5cc-1698-46fc-b989-c241c56cf760` | `2e80210d1216c859388c23c745d1d58f813036ad27bdef5e5ae27ab4f57365fa` |
| Parts Galore and Army | `junkyard-index-single-catalog-publisher` | `132156c77a2118c01ed01899939040263f92bfcf` ([#744](https://github.com/AugusDogus/junkyard-index/pull/744)) | `b1640a16-5b92-4837-ae56-38d05db87f03` | `b4c631f86b11098214e470bf5355453029901d16582340aa9669211709dbc681` |

## CrawlBudget receiver

The site stack declares the existing receiver and includes the grouped-admission and Pick Your Part ledger handlers. The receipt, byte-bound, authorization and cooldown code comes from the serving source. The narrow `--include CrawlBudget` plan is unchanged with its recorded exact artifact. Builds from the assembled graph use the combined source dependencies and retain their own manifests.

## Remaining integration

### VinPlus publisher

The VinPlus publisher uses its existing independent `junkyard-index-vinplus` stack and its `VinplusDaily` Workflow in `parallel`. It refers to the shared `CrawlReceipts` bucket and `DatabaseConnection` without transferring ownership. The operator config option `VINPLUS_ORDINARY_SCHEDULE` remains disabled by default. Use the same rebuild procedure at the #735 commit with worker name `VinplusPublisher` to match its sealed historical module and source map. The integrated build retains shared vehicle naming, source visibility, directory and search-count changes from the current site, so its module and map have different digests.

The startup repair is `3fe2158f45162037186f840ca15e7fc8fca06b29` ([#766](https://github.com/AugusDogus/junkyard-index/pull/766)). Its exact module pin is `release/parallel/VinplusPublisherCronRepair.json`. Keep the schedule flag and the new runtime mode as distinct plain-text bindings. The old flag configures Alchemy and the new mode configures the Worker. Cloudflare normalizes the deployed source map by removing the optional ignore list and reserializing the JSON. The local manifest pins the original bytes.

The site graph is a buildable base for further integration. A full-stage release still requires the exact dormant Crawler build, the existing Chesterfield, PYP replay and native receipt definitions, the current Account and Dashboard artifact pins, and the acquisition Worker source and ownership receipts. Match the exact existing stack and resource IDs for each before a combined plan. The available release receipts establish scoped plans for the historical pair. They provide no combined plan for the current staged graph.
