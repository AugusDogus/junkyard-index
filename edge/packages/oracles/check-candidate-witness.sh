#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
container=$(docker run --detach --rm --tmpfs /var/lib/postgresql/data --publish 127.0.0.1::5432 \
  --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)
cleanup() {
  docker rm --force "$container" >/dev/null
  ! docker inspect "$container" >/dev/null 2>&1
}
trap cleanup EXIT
ready=0
for _ in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then ready=1; break; fi
  sleep 1
done
test "$ready" = 1
port=$(docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$container")
[[ "$port" =~ ^[0-9]+$ ]]
export TEST_CANDIDATE_PG="postgresql://postgres@127.0.0.1:$port/postgres"
PG_MIGRATION_URL="$TEST_CANDIDATE_PG" bun run --cwd ../../apps/hosted/cloud migrate
db=(docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres)
starts=(2026-12-01T00:00:00Z 2026-12-03T00:00:00Z 2026-12-05T00:00:00Z)
roles=(jyi_buyer_witness_dec01 jyi_buyer_witness_dec03 jyi_buyer_witness_dec05)
# Keep the original unparameterized stdin invocation for the first window.
"${db[@]}" < candidate-reader.sql
for start in "${starts[@]:1}"; do
  "${db[@]}" -v window_start="$start" < candidate-reader.sql
done
for file in candidate-reader.sql candidate-reader-grants.sql; do
  if rejected=$("${db[@]}" -v window_start=2026-12-02T00:00:00Z < "$file" 2>&1); then
    echo "Unregistered window accepted by $file." >&2
    exit 1
  fi
  [[ $rejected == *'no rows returned for'* ]]
done
# The table owner can issue these grants. A role with table access can produce
# warnings and zero effective grants when its target lacks grant options.
"${db[@]}" -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE fixture_grantor;
GRANT USAGE ON SCHEMA inventory, search TO fixture_grantor;
GRANT SELECT ON ALL TABLES IN SCHEMA inventory, search TO fixture_grantor;
SQL
for i in "${!starts[@]}"; do
  window=()
  if [[ $i != 0 ]]; then window=(-v window_start="${starts[i]}"); fi
  if grant_output=$( { printf '%s\n' 'SET ROLE fixture_grantor;'; cat candidate-reader-grants.sql; } |
      "${db[@]}" "${window[@]}" 2>&1); then
    echo 'A grant without permission from the table owner passed.' >&2
    exit 1
  fi
  [[ $grant_output == *'Candidate reader grant verification failed'* ]]
  "${db[@]}" "${window[@]}" < candidate-reader-grants.sql
  "${db[@]}" "${window[@]}" < candidate-reader-grants.sql
done
"${db[@]}" <<'SQL'
BEGIN;
INSERT INTO inventory.seed(singleton, sha256, yards, vehicles) VALUES(true, repeat('a',64), 1, 2);
INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
VALUES('row52', 'F', 'Fixture Yard', 'Fixture', 'OH', 1);
INSERT INTO inventory.vehicle(vin, source, year, make, model, location_code, location_name,
  state, state_abbr, lat, lng, first_seen_at, last_seen_at)
VALUES('1FTPW14596K123456', 'row52', 2010, 'Audi', 'A3', 'F', 'Fixture Yard', 'Ohio', 'OH', 0, 0, 1, 1),
      ('1FTPW14596K123457', 'row52', 2009, 'Ford', 'F-150', 'F', 'Fixture Yard', 'Ohio', 'OH', 0, 0, 1, 1);
CREATE SCHEMA account;
CREATE TABLE account.private_test(id integer);
COMMIT;
SQL
PG_MIGRATION_URL="$TEST_CANDIDATE_PG" bun run --cwd ../../apps/hosted/cloud build:search
for i in "${!starts[@]}"; do
  for denied in 'SELECT id FROM account.private_test' 'SELECT email FROM inventory.yard' \
    'SELECT first_seen FROM search.vehicle' 'UPDATE inventory.seed SET yards = 5'; do
    if docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U "${roles[i]}" -d postgres \
      -c "$denied" >/dev/null 2>&1; then
      echo 'Candidate reader exceeded its approved grants.' >&2
      exit 1
    fi
  done
  CANDIDATE_RELAY_NEWEST_API_VERSION=3b9273e6-f19e-4095-92df-1cc362cf9caa \
    JYI_SEARCH_WINDOW_START="${starts[i]}" bun run verify:candidate-witness
  JYI_SEARCH_WINDOW_START="${starts[i]}" bun run verify:candidate-reader
done
