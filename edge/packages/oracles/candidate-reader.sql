-- Run once as the project database owner. Set the login password through the
-- trusted PlanetScale control plane before using this short-lived role.
BEGIN;
CREATE ROLE jyi_buyer_witness_dec01 LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1
  VALID UNTIL '2026-12-06T00:00:00Z';
ALTER ROLE jyi_buyer_witness_dec01 SET default_transaction_read_only = on;
ALTER ROLE jyi_buyer_witness_dec01 SET statement_timeout = '20s';
ALTER ROLE jyi_buyer_witness_dec01 SET idle_in_transaction_session_timeout = '30s';
GRANT USAGE ON SCHEMA search, inventory TO jyi_buyer_witness_dec01;
GRANT SELECT (vin, search_vin, source, service, make, make_aliases, year,
  color, known, arrival_ts, words, card)
  ON search.vehicle TO jyi_buyer_witness_dec01;
GRANT SELECT (sha256) ON inventory.seed TO jyi_buyer_witness_dec01;
GRANT SELECT (revision, sha256) ON inventory.reconciliation TO jyi_buyer_witness_dec01;
GRANT SELECT (committed_at) ON inventory.crawl_publication TO jyi_buyer_witness_dec01;
COMMIT;
