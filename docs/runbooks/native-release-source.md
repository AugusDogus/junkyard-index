# Native release source

The hosted stack entry is `edge/apps/hosted/cloud/alchemy.run.ts`. Its site graph is in `alchemy.parallel.ts`, with database, site assets, telemetry and ingress in their existing split definitions. The stack name `junkyard-index-rewrite`, stage `parallel` and logical resource IDs are unchanged.

## Serving pins

These pins describe the captured private deployment at the listed revisions. Re-read provider versions and deployment assignments before relying on a pin for an operation.

| Resource | Source | Deployed version or setting |
| --- | --- | --- |
| Api | `d92a6b501ff3fa5243e7b8ad457d72ea6f0b94bf` ([#746](https://github.com/AugusDogus/junkyard-index/pull/746)) | `3de24579-de79-4e79-9a63-cd032f49d897`, `junkyard-index-rewrite-api-parallel-cyjpvtea7bqn7ohh` |
| Marketing | Same #746 source | `d02a4ff1-b526-4b9a-a20d-69b751fd16eb`, `junkyard-index-rewrite-marketiyjk5vy26bvktdysnj7xiotj5` |
| Api with source pauses | `9f6805a488c0e3c4fead40215e4b6f1b4687397a` | `e360a3c3-659d-4e3c-9e76-b9435a7674ba`, manifest `ApiSourcePause.json` |
| Api with the published yard directory and account-aware filters | `f4e4387dd2f10d3304ca6f77908ce2f5069ca806` ([#797](https://github.com/AugusDogus/junkyard-index/pull/797)) | `24532e02-0bb4-41cb-b22a-6620a783e0db`, manifest `ApiPublishedDirectory.json` |
| Marketing pricing overlay | `9a8c9de95bde8c6aedc7398305542b39fafd8441` ([#762](https://github.com/AugusDogus/junkyard-index/pull/762)) | `7953fc74-5526-4c24-a717-88897de6f233`, manifest `MarketingPricing.json` |
| Marketing with encoded directory URLs | `61cb229e7134e1c64bc957cdca4f6094956365e2` ([#798](https://github.com/AugusDogus/junkyard-index/pull/798)) | `97d3141c-a958-41f0-b711-fb733a24f932`, manifest `MarketingDirectoryUrls.json` |
| Status routes | `f8db6cee5d91c91a4607650499ddec52635cd78d` ([#717](https://github.com/AugusDogus/junkyard-index/pull/717)), included in the #746 pair | API and Marketing, with no separate status Worker |
| VinplusPublisher before cron startup repair | `53a558ab463fbccd8b529951b74602c03c77781b` ([#735](https://github.com/AugusDogus/junkyard-index/pull/735)) | `675bb065-ab7a-4ace-8899-52970137f839`, `junkyard-index-vinplus-publisher`, `35 * * * *` |
| VinplusPublisher with cron startup repair | `3fe2158f45162037186f840ca15e7fc8fca06b29` ([#766](https://github.com/AugusDogus/junkyard-index/pull/766)) | `f6ae0e4f-2bcc-443f-8418-4bd5c9754719`, existing `35 * * * *` |
| VinplusPublisher with native observation timestamps | `f5868627e91f730c0ba48a128f2fd44d933bd7ba` ([#796](https://github.com/AugusDogus/junkyard-index/pull/796)) | `30a65825-6a73-4465-a345-1ddaae92ba14`, existing `35 * * * *` |
| SourcePauseMirror | `130f56dd07286161dee7584a7fcef8c7ef9aa284` | `d921e2be-21f0-45b1-9f37-b6a91c1db1c1`, `junkyard-index-source-pause-mirror`, `*/5 * * * *` |
| Account | `5a1e2a0cd1cb54e3a5820c5fb2de1c48ce39f7ea` | `117a1c38-6155-4dca-8b65-ae4670f5016e`, manifest `Account.json` |
| Dashboard | `70c6a14e5c7e2f5a5c85874ca4d00df9add468dd` | `401c6a67-11b8-4fb6-b11f-98b87a971317`, manifest `Dashboard.json` |
| Crawler | Source `c386840d10e153aa6b20c5602c2d547b9cf0193a`, deployment adapter `5f4fc7af9485187f54074ab3392da2a755bc0e6c` | `6e01fe36-7f9c-42d4-9be8-67b7b5f9e8d1`, manifest `Crawler.json` |
| CrawlEvidence | `62b0940f40b15abdec51d547caaeefa9c246697a` | `300c18a9-4cdd-4bad-9964-b417acc62aab`, manifest `CrawlEvidence.json` |
| ChesterfieldPublisher | `34a480f651aab0ff23860720a6ecbe97077cc6be` | `db9968a8-0098-48a3-b28b-ef71666bd698`, `junkyard-index-chesterfield-publisher` |
| HollanderParser | `1981e02a205e423b5218e7ab36fb6bc70ec0ce54` ([#769](https://github.com/AugusDogus/junkyard-index/pull/769)) | `32e48a1a-3f50-4637-8ca9-469f76647b05`, `junkyard-index-rewrite-hollandyn7yctrxvjpn4gl5tipk4hfs` |
| CrawlBudget | `3c6ab0f97d75d596b26fe1901e0db39d14ddfdb2` (Hollander streaming receiver) | `eda40bfe-0ca1-47d0-9759-23ffbd096152`, captured 2026-12-03 00:17 UTC |
| CrawlBudget with Pick Your Part ledger | `0b52a01d88cceabb259c7952720f83c88799806c` | `f6743428-e201-4110-b762-9da5ee684e6b`, manifest `CrawlBudgetPyp.json` |
| CrawlBudget with Pick Your Part and Pick-A-Part VA | `cbac6b7dd9fbbc6caeaac75c651c3ba0578e7559` | `7aea5d2e-5604-4dd6-9d09-9c1f1cff22c6`, manifest `CrawlBudgetPickapartva.json` |
| PypReplayWorker | `ab5671012c53139f479b2e63176a604f1e35a518` ([#669](https://github.com/AugusDogus/junkyard-index/pull/669)) | `313ddbdc-f51d-4f0f-8ec3-2588db9c6b06`, `junkyard-index-pyp-replay` |
| NativeReceipts | Same #669 source | `25ae6234-f167-46fa-9155-7a3ba397b6a4`, `junkyard-index-native-receipts` |
| BristolArchive | `57a7147ab27df2a22988a75e9fef8f2df0261aa3` | `5f368035-7ab8-4c4e-bc94-7a6944a7d8cc`, `junkyard-index-bristol-archive` |
| Postgres | Serving journal through `dae121f486107269f52151ebf6ba795808269f5e` | Readback confirmed IDs 1–41, including `39_pyp_crawl_ledger`, `40_source_pause` and `41_partsgalore_day`. |

The pinned API exposes the serving guest search contract. The current #746 head retains the staged account-aware search and filter routes, including an Account service binding. Its API bundle intentionally fails the serving API checksum. The later source-pause release adds source pause truth to status and checks crawl admission for new Bristol runs. The integration includes those guards and preserves the staged API shape.

The subsequent #762 pricing overlay added a 14-asset closure with SHA-256 `e48eae1a1909e6f5c8de8539a12622c55fa22b0929832c37a48a813725217459` and sealed pricing HTML SHA-256 `f50aee4d23a20f3b502880ce783899bcda8fb39467ae3e7ba57463441471e56d`. The #746 release also checked the prior and candidate static asset trees. It overlaid the served yard shell, added a compiled CSS asset and preserved unrelated bytes. The final sealed pricing overlay includes the entire 7,313-file serving tree. Its `site.sha256` manifest has SHA-256 `f185ddcedfc2c853f4d04cfae351571b3921e371ada08529a994fbd8265fcb5a`. The verified Alchemy output hash `6a2899f23c73e883c542f44dd1432ac2c43bfb3ba78e56804133d93bc2d3fd36` matches the `Site` output and `Marketing` asset hashes in the serving state. `scripts/verify-site-artifact.sh` verifies every listed file and rejects extra paths. The Worker module checks cover JavaScript and source maps.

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

Repeat the API build at the source-pause revision and use `ApiSourcePause.json` as the expected manifest to reproduce that version. Use `CrawlBudget.json`, `CrawlBudgetPyp.json` and `CrawlBudgetPickapartva.json` for the three receiver revisions listed above. Use `SourcePauseMirror.json` for the mirror at its listed revision. The mirror deploys from its own stack and was sealed with the shared site build context recorded in the builder.

The verifier checks the effective compatibility date and ordered flags, Alchemy bundle hash, entry point and the complete set of module names, byte lengths and SHA-256 hashes. The expected manifests in `release/parallel` hold only these fields.

The same builder accepts `Account`, `Dashboard`, `Crawler` and `CrawlEvidence`. Use a separate detached checkout at the listed serving revision for each. Run `bun run build:dashboard` from that revision's `edge` directory before building the Dashboard modules. Clean builds reproduced all eight Account modules, six Dashboard modules, and both module pairs for Crawler and CrawlEvidence. Provider readback matched the runtime bytes and the source maps after Cloudflare's JSON normalization.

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

The site stack declares the existing receiver with grouped admission, the Pick Your Part ledger and the Pick-A-Part VA archive policy. A clean build at the combined serving revision reproduced the runtime JavaScript. The manifest pins the original source map. Cloudflare reserializes the map during upload. The assembled graph produced `no changes` for `--include CrawlBudget` with the sealed combined artifact.

## PYP replay and Bristol Archive

The isolated `alchemy.pyp.ts` stack retains `NativeReceipts`, `PypReplayWorker` and its `PypDaily` Workflow. From the serving checkout's hosted cloud directory, `bun run build:pyp-workers <new-directory>` writes the modules and prints the module digests. The serving receipt records the entry SHA-256 `1d01fe6c458ee2fdd626d2f2a7f30b85fd0e14e97e4cdc61e6d87e47cc1704fe` for NativeReceipts and `e23cb4554f523a299740a81d1ef5c8c05c6ef963c2386641c3271284e0639691` for PypReplayWorker. Use `JUNKYARD_PYP_RECEIVER_ARTIFACT_DIR` and `JUNKYARD_PYP_REPLAY_ARTIFACT_DIR` with their respective sealed module directories. The assembled parallel PYP stack plan reported `no changes` with these artifacts.

The isolated `alchemy.bristol-archive.ts` stack retains the `BristolArchive` Worker and its existing reference to the shared `CrawlReports` bucket. Its parallel plan reported `no changes` with the retained serving artifact supplied through `JUNKYARD_BRISTOL_ARCHIVE_ARTIFACT_DIR`.

## Chesterfield and Hollander publishers

`alchemy.chesterfield.ts` owns `ChesterfieldPublisher` and `ChesterfieldDaily` in the existing `junkyard-index-chesterfield` stack and `parallel` stage. It references the shared receipt bucket and database connection. At the pinned source, `bun scripts/build-chesterfield-publisher.ts <new-directory>` reproduced the sealed entry SHA-256 `318f6ef8c8df2b07ff918ee5cc043b2472e857f717d4439bdbd30aefaca250a1` and source map SHA-256 `6426cfb8d3e5e670dd2949bda340683353906fec9fdfaf2b2cc7231a7ace7350`. Set `JUNKYARD_CHESTERFIELD_PUBLISHER_ARTIFACT_DIR` to the sealed `ChesterfieldPublisher` module directory. The complete isolated stack plan reported `no changes`.

The existing site stack dispatches `hollander-daily` to `alchemy.hollander.ts`, which owns the `HollanderParser` Worker and the `junkyard-index-hollander-daily` Workflow. The stage uses the parallel receipt bucket and database connection. The `HollanderParser` build at the pinned source reproduced the serving JavaScript SHA-256 `49244a524eec20d5c9b8710c37d8dc8c291e302f7baaa0fce5754af1368f9f13`. The original build embedded checkout paths in its source map. Use the retained sealed map with SHA-256 `b2bf4ac905fa2b63edeed9fe20cd9a99c69db120213cd9b2cb781b78e9a1558a` for an exact replay. The complete stage plan reported `no changes` with `JUNKYARD_HOLLANDER_PUBLISHER_ARTIFACT_DIR` set to that sealed module directory. Provider readback confirmed that both publishers have no public routes, workers.dev access or cron triggers.

## VinPlus publisher

The VinPlus publisher uses its existing independent `junkyard-index-vinplus` stack and its `VinplusDaily` Workflow in `parallel`. It refers to the shared `CrawlReceipts` bucket and `DatabaseConnection` without transferring ownership. The operator config option `VINPLUS_ORDINARY_SCHEDULE` remains disabled by default. Use the same rebuild procedure at the #735 commit with worker name `VinplusPublisher` to match its sealed historical module and source map. The integrated build retains shared vehicle naming, source visibility, directory and search-count changes from the current site, so its module and map have different digests.

The startup repair is `3fe2158f45162037186f840ca15e7fc8fca06b29` ([#766](https://github.com/AugusDogus/junkyard-index/pull/766)). Its exact module pin is `release/parallel/VinplusPublisherCronRepair.json`. Keep the schedule flag and the new runtime mode as distinct plain-text bindings. The old flag configures Alchemy and the new mode configures the Worker. Cloudflare normalizes the deployed source map by removing the optional ignore list and reserializing the JSON. The local manifest pins the original bytes.

At the #796 source, run `bun scripts/build-vinplus-publisher.ts <new-directory>` from the hosted cloud directory. The builder prints the manifest and writes both modules in the `VinplusPublisher` subdirectory. Compare the module sizes and SHA-256 digests with `release/parallel/VinplusPublisherTimestamps.json`. The publisher requires Postgres migration 42.

## Parallel stage preview

Use a copy of the serving Alchemy state and the sealed Worker module directories from the pins above. Set `JUNKYARD_SITE_ARTIFACT_DIR` to the original retained site assembly and restore its recorded `DASHBOARD_RETAINED_SITES` list and read-grant configuration. Alchemy stores the Site output path relative to the current directory. Start the preview in an isolated checkout with the same relative path from its hosted cloud directory to the site assembly. The pricing release layout puts the checkout beside `rollout-handoff`, which contains `site-candidate/site`.

Set `JUNKYARD_DASHBOARD_SITE_BUILD` to `769b39751ca5358f17baa26473f82af3f8200371c482f2c93267cb65ea4e42b8` when passing the sealed Dashboard module directory. Provider readback confirmed this is the live Dashboard binding from its separate rollout. A source build uses the current Site hash.

With the sealed artifacts and recorded bindings, the combined preview below reported `no changes`, including `Site` and `DashboardAssetPublication`.

```sh
bun run plan --stage parallel --no-input \
  --include Account --include Crawler --include CrawlBudget \
  --include CrawlEvidence --include Dashboard --include Marketing
```

The unfiltered `parallel` preview reported one Worker update, one deletion and two new bindings. The staged API still declares `Account` and `JUNKYARD_CUSTOMER_ALERTS_ENABLED`. `DashboardAssetPublisher` is an interrupted account API token state row with status `creating` and no recorded provider identity. Resolve the API release and token custody before considering an unfiltered apply.

The December 3 API release added the binding to the existing Account service. Its scoped plan updated Api and created Api/Account. The verification plan then reported no changes. The preceding API version and its module manifest are listed above for rollback.
