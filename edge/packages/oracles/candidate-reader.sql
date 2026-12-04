-- Run once with the SQL role administrator. For a SQL-managed role,
-- set its password through the trusted psql session before using the login.
\set ON_ERROR_STOP on
\if :{?window_start}
\else
  \set window_start 2026-12-01T00:00:00Z
\endif
-- An unregistered start stops psql before it issues DDL.
SELECT reader, expires FROM (VALUES
  ('2026-12-01T00:00:00Z', 'jyi_buyer_witness_dec01', '2026-12-06T00:00:00Z'),
  ('2026-12-03T00:00:00Z', 'jyi_buyer_witness_dec03', '2026-12-08T00:00:00Z'),
  ('2026-12-05T00:00:00Z', 'jyi_buyer_witness_dec05', '2026-12-10T00:00:00Z')
) AS windows(starts, reader, expires)
WHERE starts = :'window_start'
\gset candidate_
BEGIN;
CREATE ROLE :"candidate_reader" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1
  VALID UNTIL :'candidate_expires';
ALTER ROLE :"candidate_reader" SET default_transaction_read_only = on;
ALTER ROLE :"candidate_reader" SET statement_timeout = '20s';
ALTER ROLE :"candidate_reader" SET idle_in_transaction_session_timeout = '30s';
COMMIT;
