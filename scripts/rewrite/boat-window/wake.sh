#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 1 || ( $# == 2 && $2 == 2026-12-03T00:00:00Z ) ]] || fail 'Expected a stream and an optional registered window start.'
mode=$1
start=1796083200
label=dec01
suffix=''
selector=''
if [[ $# == 2 ]]; then
  start=1796256000
  label=dec03
  suffix=-dec03
  selector="/usr/bin/env JYI_SEARCH_WINDOW_START=$2 "
fi
control="$HOME/.local/state/junkyard-observations"
vm_name=junkyard-index-observation-$label
destinations='["junkyardindex.com"]'
case "$mode" in
  buyer) first=$((start + 3600 + 12*60)); final_due=$((start + 48*3600 + 12*60)) ;;
  ssr)   first=$((start + 48*3600 + 5*60)); final_due=$first ;;
  candidate)
    first=$((start + 3600 + 16*60)); final_due=$((start + 48*3600 + 16*60))
    control="$HOME/.local/state/junkyard-candidate-observations"
    vm_name=junkyard-index-candidate-$label
    destinations='["junkyardindex.com","us-east-1.pg.psdb.cloud","18.208.36.32","34.204.145.167","35.153.56.113"]'
    ;;
  *) fail 'Expected buyer, ssr or candidate.' ;;
esac
control+=$suffix
expires=$((start + 5*86400))
boat=("$HOME/.local/bin/boat" --no-update)
if [[ $label == dec03 ]]; then boat+=(--org personal); fi
now=$(date +%s)
(( now >= first && now < expires )) || exit 0

retire_timer() {
  if ! systemctl --user --no-block stop "junkyard-observations$suffix@$mode.timer" >/dev/null 2>&1; then
    printf '%s\n' 'Could not stop the local timer. Its verified marker prevents further Boat wakes.' >&2
  fi
}

[[ -d $control && ! -L $control && -O $control && $(stat -c %a "$control") == 700 ]] ||
  fail 'Missing or unsafe observation control directory.'
lock="$control/wake.lock"
if [[ -L $lock || ( -e $lock && ( ! -f $lock || ! -O $lock || $(stat -c %a "$lock") != 600 ) ) ]]; then
  fail 'Unsafe observation VM lock. Inspect the private control directory.'
fi
exec 9>>"$lock"
flock -w 1500 9 || fail 'Timed out waiting for the shared observation VM lock.'
now=$(date +%s)
(( now >= first && now < expires )) || exit 0

binding="$control/vm-id"
[[ -f $binding && ! -L $binding && -O $binding && $(stat -c %a "$binding") == 600 ]] ||
  fail 'Missing or unsafe observation VM binding.'
mapfile -t ids < "$binding"
[[ ${#ids[@]} == 1 && ${ids[0]} =~ ^bx_[a-zA-Z0-9]+$ ]] || fail 'Invalid observation VM ID.'
vm=${ids[0]}
if [[ $mode == candidate ]]; then
  pin="$control/worker-version"
  [[ -f $pin && ! -L $pin && -O $pin && $(stat -c %a "$pin") == 600 ]] ||
    fail 'Missing or unsafe verified stage version file.'
  mapfile -t versions < "$pin"
  [[ ${#versions[@]} == 1 && ${versions[0]} =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] ||
    fail 'Invalid immutable stage Worker version.'
  version=${versions[0]}
fi
marker="$control/$vm-${start}000-$mode.verified"
if [[ -e $marker || -L $marker ]]; then
  [[ -f $marker && ! -L $marker && -O $marker && $(stat -c %a "$marker") == 600 &&
    $(<"$marker") == 'durableHours=48 final=verified' ]] || fail 'Invalid verified marker. Inspect the private control directory.'
  retire_timer
  exit 0
fi

state() {
  timeout -k 3 20 "${boat[@]}" info --json "$vm" 2>/dev/null |
    jq -er --arg id "$vm" --arg name "$vm_name" --arg label "$label" --argjson destinations "$destinations" --arg reason "${1:-capture}" '
      .sandbox | select(.id == $id and .name == $name) |
      select($reason == "stop" or (
        ($label == "dec01" or .type == "small") and
        .holdsCreatorLogins == false and .monitoring == false and .snapshots == true and
        .network.mode == "allow" and (.network.allow | sort) == ($destinations | sort) and
        ((.network.inboundAllow // []) | length) == 0 and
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
      status=$(timeout -k 3 20 "${boat[@]}" stop --status "$stop_id" --json "$vm" 2>/dev/null |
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
          stop_id=$(timeout -k 3 40 "${boat[@]}" stop --json "$vm" 2>/dev/null |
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

state stop >/dev/null || fail 'The bound observation VM identity could not be verified.'
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
phase=$(state) || fail 'The bound observation VM network policy could not be verified.'
if [[ $phase == stopping ]]; then
  stop_and_confirm || fail 'Previous observation VM stop is incomplete.'
  phase=stopped
fi
case "$phase" in
  stopped)
    ttl=$((expires - $(date +%s)))
    (( ttl > 0 )) || exit 0
    if (( ttl > 900 )); then ttl=900; fi
    timeout -k 5 150 "${boat[@]}" resume --no-env --ttl "$ttl" "$vm" >/dev/null 2>&1 ||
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
  timeout -k 5 "$((limit + 12))" "${boat[@]}" exec --timeout "$limit" "$vm" "$command" >/dev/null 2>&1
}

edge=/home/user/repo/edge
bun=/home/user/toolchain/node_modules/.bin/bun
cli=packages/oracles/src/observation-command.ts
data=/home/user/observations
roles=/home/user/observation-roles
capture="$bun --no-env-file $cli capture $mode $data"
judge="$bun --no-env-file $edge/$cli judge $mode $data"
if [[ $mode == candidate ]]; then
  bun=/home/user/.bun/bin/bun
  roles=/home/user/candidate-observation-roles
  data=/home/user/candidate-observations
  capture="$bun --no-env-file packages/oracles/src/sync-candidate-witness.ts due $data $version"
  judge="$bun --no-env-file $edge/packages/oracles/src/judge-candidate-witness.ts $data $version"
fi
remote 540 "umask 077; cd $edge && $selector$capture >$data/$mode-last-capture.log 2>&1" ||
  fail 'Observation capture failed. The next scheduled wake retries outstanding slots.'

# Exit 42 is emitted only when this capture has no verified final. The judge runs
# in a separate network namespace without read access to the capture roles.
rc=0
remote 120 "umask 077; if ! test -f $data/$mode-final.verified; then exit 42; fi
  sudo -n systemd-run --quiet --pipe --wait --collect -p User=user -p PrivateNetwork=yes \
    -p InaccessiblePaths=$roles -p WorkingDirectory=$edge -p UMask=0077 \
    $selector$judge >$data/$mode-last-judge.log 2>&1 || exit 1" || rc=$?
case "$rc" in
  0) judged=1 ;;
  42)
    if (( now >= final_due )); then
      fail 'The final observation manifest is still missing. A scheduled retry will check outstanding slots.'
    fi ;;
  *) fail 'The credential-free observation judge failed.' ;;
esac
