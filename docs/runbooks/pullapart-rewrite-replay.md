# Pull-A-Part historical replay

The November 25 Fort Myers archive contains four vehicle searches and a 40-make roster. The November 27 Pittsburgh archive contains two searches and a 36-make roster. Together they contain 876 distinct VINs, all in the exact-match groups. These are historical Pull-A-Part API responses. The production source key is `pullapart`. Its 35 publishing yards include 32 Pull-A-Part and three U-Pull-&-Pay locations.

## Reproduce the comparison

Use the cached provider bodies and two read-only Turso inventory exports. Keep the raw inputs, prepared inventory and golden vehicles outside Git. The preparer checks the original file hashes before exposing its restricted public fields. Only the files listed by its manifest and the manifest itself go to the replay host.

```sh
umask 077
oracle="$PWD/edge/packages/oracles/src"
cache="$HOME/.cache/junkyard-index"
python3 "$oracle/pullapart-archive.py" \
  "$cache/stale-yards/audit-1125b" "$cache/backlog-1127/frozen/live" \
  "$cache/rewrite-oracles/inventory-precise-20261130T0624Z.ndjson" \
  "$cache/rewrite-oracles/inventory-reconcile-20261130T1724Z.ndjson" "$prepared"
```

Use absolute paths for `prepared`, `golden` and the offline runner. The pinned checkout must contain its original dependencies. The reference runner checks revision `564e6ffc2515cf14820ade8c9c727e0bf88ec004`, checks its source tree and disables fetch. On the replay host, run the legacy transform before invoking the candidate.

```sh
(cd "$pinned_legacy" && bun --no-env-file run - "$prepared" \
  < "$oracle/pullapart-reference.fixture") > "$golden"
bun run --cwd edge/packages/oracles judge:pullapart-replay "$prepared" \
  0466f909b21f30df94377ee29b37cfbe7d4d9b29bf746b691fa6cfcc04206173 "$golden"
```

The six searches produced 876 distinct vehicle rows in both the pinned and candidate transforms. All 25 connector fields matched with enrichment absent and with the previous published cache supplied. All 6,132 cache reuse decisions matched across the seven weekly cohorts. The candidate also matched the independent published source fields, including VIN, stock number, yard, year, row, source make/model, availability date and detail URL. The archived search rows all have null inline enrichment. The yard identity, operator and coordinates used by this comparison come from the published inventory. The archive contains zero native location, ZIP, detail or photo responses. Live geocoding, detail/photo retrieval, other-match groups and full daily API coverage require separate evidence.

The cache comparison supplies the same November 30 public enrichment values to both implementations and checks all seven refresh cohorts. The archived searches predate that cache snapshot. Their original cache-hit decisions and upstream detail responses remain unknown.

The 06:24 UTC November 30 publication contains 43,972 Pull-A-Part vehicles, including 43,012 fresh observations. The 17:24 UTC publication contains 43,303, including 42,973 fresh observations and 330 retained absences. The judge validates the projected public vehicle schema, total and yard counts across both snapshots. The 17:24 inventory export has SHA-256 `2c8d6a7c7831f3560761bc8e0bb5757546670614bd1bd3ec1edff7bb7214d2b4`. Archive comparison never fetches a public origin or advances an acceptance day.

## November 30 request evidence

The private R2 capture of reports emitted by the Vercel crawler through 15:00 UTC contains 135 distinct Pull-A-Part reports uploaded from 07:01:13.860 to 07:35:12.513 UTC. All 14,109 wire dispatches returned HTTP 200 without a recorded challenge. The host counts were 7,660 inventory, 6,149 image service, 165 ZIP and 135 external interchange. Zero dispatches had a yard label. HTTP methods, paths, deployment and run IDs are absent from these payloads. The accepted source run at 07:36 UTC recorded 1,342 make pages and 42,973 unique vehicles. The source's 35 yard checks recorded a fetched outcome. Daily per-yard request caps require suitably attributed observations from both stacks.

## Accepted workflow evidence

The retained November 30 Pull-A-Part source run `bbf84673-9db0-4f1e-97e1-f441f2effc58` points to workflow `wrun_41M8NM35SC0GNPHEB8EGDY3676`. Both the source's chunk pointer array and the matching Vercel Blob prefix contained zero staged chunks on inspection. The workflow preserved all 135 consecutive chunk outputs, including ending cursor, cumulative page count and vehicle count. Its final result records 1,342 pages, 42,973 unique vehicles and zero duplicates, rejections or errors.

The private aggregate certificate has SHA-256 `9018728d3f4009dc405c0717256df71d7f75f3f574a2e211cd36438b0123a105`. It binds the two workflow data pages and the Vercel log capture. Seven archived Vercel invocations explicitly identify the same run. Five truncate at 256 log messages. The surviving 1,202 distinct yard/make results account directly for 38,108 vehicles. Single-yard chunk residuals establish another 4,501. Of 35 yards, 29 have uniquely recoverable counts. Three cross-yard gaps leave 364 vehicles with multiple valid allocations.

| Yard pair | Unallocated vehicles | Feasible first-yard total | Feasible second-yard total |
| --- | ---: | ---: | ---: |
| 7 and 8 | 131 | 1,248–1,379 | 1,586–1,717 |
| 18 and 19 | 100 | 1,198–1,298 | 1,009–1,109 |
| 27 and 29 | 133 | 789–922 | 1,420–1,553 |

The 29 exact yard counts cover 35,359 vehicles. The three pairs account for 2,965, 2,307 and 2,342 respectively. These logs alone leave six individual yard counts unresolved.

The separate database reconstruction establishes all 35 seed counts. The named production run accepted only `pullapart`, claimed its commit at `1796024121324` and published successfully at `1796024172776`. The missing-vehicle sweep and later commit stamps establish that the 42,973 distinct fresh VINs in the frozen export were accepted at their recorded yards. All 29 exact counts and all three paired totals agree with the independent workflow evidence. Yards 7 and 8 had 1,268 and 1,697 accepted vehicles, yards 18 and 19 had 1,224 and 1,083, and yards 27 and 29 had 861 and 1,481. This establishes the November 30 seed. Daily matched crawls and attributed request counts still require live observations. [Reproduce the database proof](pullapart-baseline-proof.md)

Verify the private capture using `summarize:crawl-reports` in the oracles package and select `sourceHostYardDays` for `source=="pullapart"`. The capture SHA-256 is `ef794368f54381a53940f09fb53b704e787dc4620d49d736521562741c6f9f64`. The underlying capture and normalized vehicle data stay in project-controlled storage. The offline replay adds $0/month.
