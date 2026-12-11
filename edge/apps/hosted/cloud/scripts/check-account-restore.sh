#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} != inside ]]; then
  : "${ACCOUNT_RESTORE_SQLD:?Supply the local sqld binary.}"
  exec unshare -Urn bash "$0" inside "$@"
fi

ip link set lo up
test "$(ip -o link show | wc -l)" = 1

oracle="$2"
recovery="$3"
export ACCOUNT_RESTORE_URL=http://127.0.0.1:18487
unset ACCOUNT_RESTORE_READ_TOKEN

"$ACCOUNT_RESTORE_SQLD" --no-welcome --http-listen-addr 127.0.0.1:18487 -d "$PWD/account-restore" >sqld.log 2>&1 &
server=$!
cleanup() {
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
}
trap cleanup EXIT
for _ in {1..50}; do
  curl -fs "$ACCOUNT_RESTORE_URL/health" >/dev/null && break
  sleep .1
done
curl -fs "$ACCOUNT_RESTORE_URL/health" >/dev/null

python3 - "$recovery" >account-restore.sql <<'PY'
import sqlite3
import sys
with sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True) as db:
    print("PRAGMA foreign_keys=OFF;")
    print("\n".join(db.iterdump()))
PY

cd "$oracle/.."
bun --no-env-file -e '
  import { createClient } from "@libsql/client/web";
  const client = createClient({url: process.env.ACCOUNT_RESTORE_URL});
  await client.executeMultiple(await Bun.file(process.argv[1]).text());
  client.close();
' "$TEST_PG_SOCKET/account-restore.sql"
verify() { bun --no-env-file "$oracle/verify-account-restore.ts" "$recovery"; }
verify >"$TEST_PG_SOCKET/account-restore-receipt.json"
verify >"$TEST_PG_SOCKET/account-restore-repeat.json"
cmp "$TEST_PG_SOCKET"/account-restore-{receipt,repeat}.json
cat "$TEST_PG_SOCKET/account-restore-receipt.json"

mutate() {
  bun --no-env-file -e '
    import { createClient } from "@libsql/client/web";
    const client = createClient({url: process.env.ACCOUNT_RESTORE_URL});
    await client.executeMultiple(process.argv[1]);
    client.close();
  ' "$1"
}
refuses() {
  if verify >"$TEST_PG_SOCKET/account-restore-refusal.log" 2>&1; then
    echo "Account restore readback accepted a divergent target." >&2
    exit 1
  fi
  grep -Fx "$1" "$TEST_PG_SOCKET/account-restore-refusal.log"
}
mutate "UPDATE session SET user_agent='different' WHERE id='new-session'"
refuses "Restored count or row digest differs for session."
mutate "UPDATE session SET user_agent=NULL WHERE id='new-session';
        PRAGMA foreign_keys=OFF; UPDATE saved_search SET user_id='orphan' WHERE id='member-search'"
refuses "Restored database has unresolved foreign keys in saved_search."
mutate "UPDATE saved_search SET user_id='member' WHERE id='member-search';
        DROP INDEX session_token_unique"
refuses "Restored schema differs for session."
