#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
out=$(realpath -m -- "${1:?Pass a new private directory beneath the project rewrite-oracles cache}")
cache=$(realpath -- "$HOME/.cache/junkyard-index/rewrite-oracles")
case "$out" in "$cache"/*) ;; *) echo "Choose an output directory under $cache." >&2; exit 1 ;; esac
bun_bin=$(command -v bun)
for value in "$root" "$out" "$bun_bin" "$HOME"; do
  [[ "$value" =~ ^/[a-zA-Z0-9_./-]+$ ]] || { echo "The service filenames need simple absolute paths." >&2; exit 1; }
done
mkdir -m 700 -- "$out"
mkdir -m 700 -- "$out/units" "$out/evidence"
unit=junkyard-index-buyer-shadow-dec01
cat > "$out/units/$unit.service" <<UNIT
[Unit]
Description=Collect Junkyard Index buyer observation evidence for December 1 and 2
[Service]
Type=oneshot
WorkingDirectory=$root
UMask=0077
TimeoutStartSec=12min
Environment=CANDIDATE_SEARCH_ORIGIN=https://junkyard-index-rewrite-api-parallel-cyjpvtea7bqn7ohh.augusdogus.workers.dev
ExecStart=/usr/bin/flock -n $out/runner.lock /usr/bin/bash $root/scripts/rewrite/run-buyer-shadow-hour.sh $bun_bin $out/evidence
UNIT
cat > "$out/units/$unit.timer" <<UNIT
[Unit]
Description=48 completed hours of Junkyard Index buyer observations
[Timer]
OnCalendar=2026-12-01 01..23:12:00 UTC
OnCalendar=2026-12-02 *:12:00 UTC
OnCalendar=2026-12-03 00:12:00 UTC
AccuracySec=10s
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemd-analyze --user verify "$out/units/$unit.service" "$out/units/$unit.timer"
echo "Prepared $out/units/$unit.service and $out/units/$unit.timer"
