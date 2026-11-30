# Replay Misiuk Motors on the parallel stack

Set `archive` to the private coverage directory containing `parent-bigtruckpage-independent01`, `parallel-il-mo-ks` and `parallel-ny-nj-de`. Set `golden` to a new filename outside the repository. Populate the pinned references and install the pinned legacy dependencies in the reference checkout or set `NODE_PATH` to their installed directory. From the rewrite worktree run

```sh
bash scripts/rewrite/bigtruckpage-golden.sh "$archive" "$golden"
bun run --cwd edge/packages/oracles judge:bigtruckpage-crawl "$archive" "$golden"
```

The pinned connector reads seven archived HTTP responses in four chunks. The judge verifies all 1,266,400 bytes against the independently pinned originals, resumes the candidate from serialized checkpoints, and compares all 48 ordered vehicles, two rejected listings and their protected VINs, one yard and 50 processed rows. The historical native label for listing 359048 was `Ic Bus`. The pinned production normalizer maps it to `IC Corporation`. All 1,200 application fields must agree, including that label.

The judge also alters a closing response's whitespace, total, page number and VIN, removes the terminal response, and supplies a previous count of 100. Each control must prevent completion.

Live qualification requires a shared request budget, yard attribution and three consecutive accepted runs. This replay sends zero yard requests. Incremental cost is $0 per month.
