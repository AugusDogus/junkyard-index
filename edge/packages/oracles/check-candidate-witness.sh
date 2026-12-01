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
"${db[@]}" < candidate-reader.sql
# The table owner can issue these grants. A role with table access can produce
# warnings and zero effective grants when its target lacks grant options.
"${db[@]}" -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE fixture_grantor;
GRANT USAGE ON SCHEMA inventory, search TO fixture_grantor;
GRANT SELECT ON ALL TABLES IN SCHEMA inventory, search TO fixture_grantor;
SQL
if grant_output=$( { printf '%s\n' 'SET ROLE fixture_grantor;'; cat candidate-reader-grants.sql; } |
    "${db[@]}" 2>&1); then
  echo 'A grant without permission from the table owner passed.' >&2
  exit 1
fi
[[ $grant_output == *'Candidate reader grant verification failed'* ]]
"${db[@]}" < candidate-reader-grants.sql
"${db[@]}" <<'SQL'
BEGIN;
INSERT INTO inventory.seed(singleton, sha256, yards, vehicles) VALUES(true, repeat('a',64), 1, 1);
INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
VALUES('row52', 'F', 'Fixture Yard', 'Fixture', 'OH', 1);
INSERT INTO inventory.vehicle(vin, source, year, make, model, location_code, location_name,
  state, state_abbr, lat, lng, first_seen_at, last_seen_at)
VALUES('1FTPW14596K123456', 'row52', 2010, 'Audi', 'A3', 'F', 'Fixture Yard', 'Ohio', 'OH', 0, 0, 1, 1);
CREATE SCHEMA account;
CREATE TABLE account.private_test(id integer);
COMMIT;
SQL
PG_MIGRATION_URL="$TEST_CANDIDATE_PG" bun run --cwd ../../apps/hosted/cloud build:search
for denied in 'SELECT id FROM account.private_test' 'SELECT email FROM inventory.yard' \
  'SELECT first_seen FROM search.vehicle' 'UPDATE inventory.seed SET yards = 5'; do
  if docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U jyi_buyer_witness_dec01 -d postgres \
    -c "$denied" >/dev/null 2>&1; then
    echo 'Candidate reader exceeded its approved grants.' >&2
    exit 1
  fi
done
bun run verify:candidate-witness
bun run verify:candidate-reader
