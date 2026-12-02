# PYP ordinary field wave

Vercel owns every yard request during passive qualification. The parallel PypDaily Workflow consumes immutable R2 objects. Its page steps do not fetch from PYP. No cron or database migration is part of this release.

## Release owner preflight

1. Combine this Vercel change above the current serving release, including the December search window, Bristol, Tulsa, Pull-A-Part and Row52 recorders. Verify the production deployment, protected bindings and ten cron schedules after any promotion. Keep the preceding deployment ready.
2. Let the native writer owner finish the #625 rollout. Verify the parallel Alchemy state, the deployed Crawler version and PypDaily binding, the CrawlReceipts bucket, and the separately authenticated NativeReceipts Worker from #593. A healthy CrawlBudget endpoint alone does not exercise the PYP route. Use an owner-controlled synthetic prefix to verify a conditional PUT and matching ETag, independent read-only GET and rejection of unauthorized writes. Keep the write key separate from the readback credentials.
3. The release owner records the shared writer window, single Vercel sender, active schedules, host and per-store limits, retries, shared cooldown ownership and current PYP activity. Start with passive census only if measuring the ordinary rate. Enable the nullable `PYP_NATIVE_ARCHIVE_KEY` and `PYP_FIELD_DAY=YYYY-MM-DD` on the intended production deployment before the first ordinary source step to retain its bodies. Setting the day alone records physical curl evidence. Keep candidate admissions disabled.
4. The observed PYP waves began at 07:00:40, 07:00:40 and 07:00:34 UTC on November 30, December 1 and December 2 respectively. The earliest prospective wave on this schedule is December 3 around 07:00 UTC, conditional on the owner's preflight. A late release or missing window moves observation to the next fresh daily workflow. Allow ordinary scheduling to start it. A partial run cannot supply missing opening receipts.

Every native PYP source step attempt on the selected day writes a private Blob under `rewrite/pyp/physical/v1/<day>/`. It records an execution interval for each direct curl process, its host, store and zero-based page, outcome and attempt UUID. A directory send is host-wide. Time bounds include process startup and return. Responses and sent-but-unanswered requests count. Pre-send DNS or connection failures with zero request bytes are recorded separately. Indeterminate sends, overflow, duplicate step executions or missing receipts withhold the comparison. Archive uploads are outside the yard accounting scope.

The release carries the winning native digest in the existing guarded Turso source cursor. It needs no migration from #585 or #594. Runs pinned to a deployment which understands the cursor must finish there. For rollback, disable future field days, let active PYP runs drain on their pinned deployment and retain read access to existing evidence.

## Readback

Use a private operator directory. Preserve the original bytes and the provider API response metadata for each independent read. Store no credentials, signed URLs or raw source material in Git.

| File | Owner read |
| --- | --- |
| `close.json` | JSON stdout of `close:pyp-publication` on the native closer stack. It checks both Turso primary keys, the terminal cursor and every winning R2 link. Use the default cursor head storage for this release. |
| `manifest.json` | Independent R2 GET of the exact manifest key named by the close. |
| `roster.json` | From complete, paginated Vercel execution history, supply `{day, runId, workflowRunId, workerVersionId, steps: [{stepId, attempt}]}`. Include every PYP chunk attempt of that run, including failed, raced, cached and retried steps. Pin the expected Cloudflare version from the owner's native deployment receipt. |
| `receipts.json` | Independently list the whole physical day prefix and read each immutable Blob. Supply `[{pathname, body}]` for this run. Account separately for any other run on the day. Re-list until the roster and object identities are stable. |
| `ordinary.json`, `ordinary.json.manifest.json` | Whole-prefix ordinary Vercel crawl-report capture and its independent double-list custody receipt. Cover the entire UTC day and allow for late delivery. The judge reconciles every physical send to www.pyp.com by store, HTTP status and challenge state. |
| `instance.json` | Cloudflare Workflows instance GET result for `pyp-<day>-<runId>` on the pinned PypDaily workflow. Archive all pages of native step history and the version ID. R2 writes alone cannot establish where the consumer ran. |
| `result.json` | Independent, byte-preserving R2 GET of `staging/pyp/<day>/<runId>/result.json`. Its digest covers every yard and page piece. |

Run `bun scripts/rewrite/judge-pyp-field.ts <private-directory>`. The judge compares each winning curl attempt and its finish time with its raw receipt, and each physical Worker step with the independent ordinary replay. The output counts extra retries and losing attempts for this run. Compare all traffic on the host over the complete UTC day, including other runs, against a complete ordinary baseline. Compare timestamp intervals and cooldowns against the shared writer ledger. An overlapping or inconclusive interval needs independent timing evidence. A passing run readback still needs an accepted Postgres publication and per-store inventory reconciliation for daily gate credit. Worker replay over R2 supplies no physical Worker-to-yard egress measurement.

December 1 had 5,285 archived crawl reports and zero PYP reports. The accepted ordinary PYP row recorded 179 logical pages and 72,851 vehicles. December 2 recorded 177 pages and 72,380 vehicles. Both runs had zero residual ordinary snapshot pointers in the bounded readback and lacked a native receipt head. Neither provides a complete physical baseline or a qualified day.

Fixed incremental cost is $0/month. A selected day adds a private Blob write per step attempt, bounded native R2 writes with readbacks, private replay operations and usage-based compute. No customer, billing or alert records enter the capture.
