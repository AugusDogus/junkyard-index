-- Run once with the SQL role administrator. For a SQL-managed role,
-- set its password through the trusted psql session before using the login.
BEGIN;
CREATE ROLE jyi_buyer_witness_dec01 LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1
  VALID UNTIL '2026-12-06T00:00:00Z';
ALTER ROLE jyi_buyer_witness_dec01 SET default_transaction_read_only = on;
ALTER ROLE jyi_buyer_witness_dec01 SET statement_timeout = '20s';
ALTER ROLE jyi_buyer_witness_dec01 SET idle_in_transaction_session_timeout = '30s';
COMMIT;
