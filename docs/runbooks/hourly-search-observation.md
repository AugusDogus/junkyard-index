# December buyer search observation

Collect natural buyer traffic from 2026-12-01 00:00 through 2026-12-03 00:00 UTC. The existing production receiver records only reviewed public search fields. The timer reads its private receipts, Algolia query logs, an indexed Turso publication and visibility checkpoint, and the project's parallel search Worker and Postgres database. Each evidence file is private to the operator. Keep the checkout and its installed dependencies at the tested revision through finalization.

## Schedule

From the checkout, prepare a new directory under the project cache. Record the printed unit paths. Confirm the receiver deployment and its UTC window, the production and parallel environment files, and persistence of the user service manager before activation.

```sh
out="$HOME/.cache/junkyard-index/rewrite-oracles/dec01-hourly"
bash scripts/rewrite/prepare-buyer-shadow-timer.sh "$out"
unit=junkyard-index-buyer-shadow-dec01
systemctl --user link "$out/units/$unit.service"
systemctl --user enable --now "$out/units/$unit.timer"
systemctl --user show "$unit.timer" -p ActiveState -p NextElapseUSecRealtime
```

The timer runs 48 times, each at 12 minutes past the completed UTC hour. Its first tick is December 1 at 01:12 UTC and its last is December 3 at 00:12 UTC. A single lock excludes concurrent captures. Each run selects the latest eligible hour and, when behind, one earlier missing hour.

## Monitor and recover

```sh
systemctl --user status "$unit.timer" "$unit.service"
journalctl --user -u "$unit.service" --since "2026-12-01 00:00 UTC"
find "$out/evidence" -name '*-report.json' | wc -l
```

Before December 6 at 00:00 UTC, rerun a missed or failed hour with `systemctl --user start "$unit.service"`. Inspect the command status and completed-hour count after each run. Late capture can miss older Algolia rows. A persisted input is immutable and reused on retry. If a candidate was unavailable at capture time, the report retains the gap. Once the receiver expires, its missing buckets cannot be recovered by polling.

Finalization runs after hour 47 and reads private files only. It validates all 48 sets of inputs, identifies ambiguous physical requests across overlapping slices and verifies candidate comparisons against the globally matched requests. To reproduce the verdict after expiry, run the following from the checkout.

```sh
bun edge/packages/oracles/src/capture-hourly-shadow.ts finalize "$out/evidence"
```

A nonzero exit with a published `final.json` identifies physical evidence gaps, archive coverage gaps, unsupported candidate comparisons or measured differences. Inspect the slice coverage and candidate counts. Rank or page differences need an explanation against buyer behavior. The SQL roster, current inventory checkpoint and recorded result establish different facts. Historical inventory, grant identity and actual mounted visibility require independent evidence. This runner awards zero gate days.

## Read budget and cost

The nominal 48-hour run permits 48 read-only Redis commands, up to 144 Algolia log GETs, 48 indexed Turso statements, up to 96 independent Postgres roster comparisons and up to 768 private Worker search requests. Each Turso statement examines at most 65 recent run rows per registered source. Truncation withholds the authoritative visibility classification. Log pages contain up to 1,000 entries each. Retries before an input was persisted can add reads. The runner provisions no service and adds $0/month in fixed recurring cost. Usage comes from the existing plans.

## Retire the timer

After the last capture and finalization, disable the project units and verify their absence from the timer list. Retain the evidence and units in the private project cache.

```sh
systemctl --user disable --now "$unit.timer"
systemctl --user disable "$unit.service"
systemctl --user daemon-reload
systemctl --user list-timers --all "$unit.timer"
```
