#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 1 ]] || fail 'Expected buyer or ssr.'
mode=$1
case "$mode" in
  buyer) first=1796087520; final_due=1796256720 ;; # Dec 1 01:12 to Dec 3 00:12 UTC
  ssr)   first=1796256300; final_due=$first ;;    # Dec 3 00:05 UTC
  *) fail 'Expected buyer or ssr.' ;;
esac
expires=1796515200 # 2026-12-06 00:00 UTC
control="$HOME/.local/state/junkyard-observations"
boat="$HOME/.local/bin/boat"
now=$(date +%s)
(( now >= first && now < expires )) || exit 0

retire_timer() {
  if ! systemctl --user --no-block stop "junkyard-observations@$mode.timer" >/dev/null 2>&1; then
    printf '%s\n' 'Could not stop the local timer. Its verified marker prevents further Boat wakes.' >&2
  fi
}

[[ -d $control && ! -L $control && -O $control && $(stat -c %a "$control") == 700 ]] ||
  fail 'Missing or unsafe observation control directory.'
exec 9>>"$control/wake.lock"
flock -w 1500 9 || fail 'Timed out waiting for the shared observation VM lock.'
now=$(date +%s)
(( now >= first && now < expires )) || exit 0

binding="$control/vm-id"
[[ -f $binding && ! -L $binding && -O $binding && $(stat -c %a "$binding") == 600 ]] ||
  fail 'Missing or unsafe observation VM binding.'
mapfile -t ids < "$binding"
[[ ${#ids[@]} == 1 && ${ids[0]} =~ ^bx_[a-zA-Z0-9]+$ ]] || fail 'Invalid observation VM ID.'
vm=${ids[0]}
marker="$control/$vm-1796083200000-$mode.verified"
if [[ -f $marker && ! -L $marker && -O $marker && $(<"$marker") == 'durableHours=48 final=verified' ]]; then
  retire_timer
  exit 0
fi

state() {
  timeout -k 3 20 "$boat" --no-update info --json "$vm" 2>/dev/null |
    jq -er --arg id "$vm" --arg reason "${1:-capture}" '
      .sandbox | select(.id == $id and .name == "junkyard-index-observation-dec01") |
      select($reason == "stop" or (
        .holdsCreatorLogins == false and .monitoring == false and .snapshots == true and
        .network.mode == "allow" and .network.allow == ["junkyardindex.com"] and
        .network.inbound == "boat-only" and .network.source == "sandbox" and
        (.network.status == "enforced" or (
          (.state == "stopped" or .state == "stopping") and
          .network.status == "pending" and .network.pendingReason == "host"
        ))
      )) | .state | strings' 2>/dev/null
}

stop_and_confirm() {
  local until=$((SECONDS + 240)) phase stop_id='' status=''
  while (( SECONDS < until )); do
    if [[ -n $stop_id && $status != completed ]]; then
      status=$(timeout -k 3 20 "$boat" --no-update stop --status "$stop_id" --json "$vm" 2>/dev/null |
        jq -er '.stop.status | strings' 2>/dev/null) || status=unavailable
      case "$status" in
        completed) ;;
        failing|superseded) return 1 ;;
        *) sleep 3; continue ;;
      esac
    fi
    phase=$(state stop) || phase=unavailable
    case "$phase" in
      stopped) return 0 ;;
      idle|running)
        if [[ -z $stop_id ]]; then
          stop_id=$(timeout -k 3 40 "$boat" --no-update stop --json "$vm" 2>/dev/null |
            jq -er --arg id "$vm" 'select(.sandbox.id == $id) | .operation.id |
              strings | select(test("^stop_[A-Za-z0-9]+$"))' 2>/dev/null) || stop_id=''
        fi ;;
    esac
    sleep 3
  done
  return 1
}

judged=0
finish() {
  local result=$?
  trap - EXIT
  trap '' HUP INT TERM
  if ! stop_and_confirm; then
    fail 'Observation VM stop was not confirmed. Inspect its Boat status.'
  fi
  if (( result == 0 && judged )); then
    printf '%s\n' 'durableHours=48 final=verified' > "$marker"
    retire_timer
  fi
  exit "$result"
}

phase=$(state) || fail 'The bound observation VM identity or network policy could not be verified.'
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [[ $phase == stopping ]]; then
  stop_and_confirm || fail 'Previous observation VM stop is incomplete.'
  phase=stopped
fi
case "$phase" in
  stopped)
    ttl=$((expires - $(date +%s)))
    (( ttl > 0 )) || exit 0
    if (( ttl > 900 )); then ttl=900; fi
    timeout -k 5 150 "$boat" --no-update resume --no-env --ttl "$ttl" "$vm" >/dev/null 2>&1 ||
      fail 'Boat could not resume the observation VM.'
    until=$((SECONDS + 60))
    while (( SECONDS < until )); do
      phase=$(state) || phase=unverified
      [[ $phase == idle || $phase == running ]] && break
      sleep 2
    done ;;
esac
[[ $phase == idle || $phase == running ]] || fail 'Observation VM is outside a runnable state.'

remote() {
  local limit=$1 command=$2 remaining=$(($expires - $(date +%s)))
  (( remaining > 0 )) || return 1
  if (( limit > remaining )); then limit=$remaining; fi
  timeout -k 5 "$((limit + 12))" "$boat" --no-update exec --timeout "$limit" "$vm" "$command" >/dev/null 2>&1
}

edge=/home/user/repo/edge
bun=/home/user/toolchain/node_modules/.bin/bun
cli=packages/oracles/src/observation-command.ts
data=/home/user/observations
remote 540 "umask 077; cd $edge && $bun --no-env-file $cli capture $mode $data >$data/$mode-last-capture.log 2>&1" ||
  fail 'Observation capture failed. The next scheduled wake retries outstanding slots.'

# Exit 42 is emitted only when this capture has no verified final. The judge runs
# in a separate network namespace without read access to the capture roles.
rc=0
remote 120 "umask 077; if ! test -f $data/$mode-final.verified; then exit 42; fi
  sudo -n systemd-run --quiet --pipe --wait --collect -p User=user -p PrivateNetwork=yes \
    -p InaccessiblePaths=/home/user/observation-roles -p WorkingDirectory=$edge -p UMask=0077 \
    $bun --no-env-file $edge/$cli judge $mode $data >$data/$mode-last-judge.log 2>&1 || exit 1" || rc=$?
case "$rc" in
  0) judged=1 ;;
  42)
    if (( now >= final_due )); then
      fail 'The final observation manifest is still missing. A scheduled retry will check outstanding slots.'
    fi ;;
  *) fail 'The credential-free observation judge failed.' ;;
esac
