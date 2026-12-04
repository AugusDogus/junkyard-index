-- Run as the migration owner of the target schemas and tables. The pool's
-- SQL-managed login must already exist on this project database.
\set ON_ERROR_STOP on
\if :{?window_start}
\else
  \set window_start 2026-12-01T00:00:00Z
\endif
SELECT reader FROM (VALUES
  ('2026-12-01T00:00:00Z', 'jyi_buyer_witness_dec01'),
  ('2026-12-03T00:00:00Z', 'jyi_buyer_witness_dec03'),
  ('2026-12-05T00:00:00Z', 'jyi_buyer_witness_dec05')
) AS windows(starts, reader)
WHERE starts = :'window_start'
\gset candidate_
BEGIN;
GRANT USAGE ON SCHEMA search, inventory TO :"candidate_reader";
GRANT SELECT (vin, search_vin, source, service, make, make_aliases, year,
  color, known, arrival_ts, words, card)
  ON search.vehicle TO :"candidate_reader";
GRANT SELECT (sha256) ON inventory.seed TO :"candidate_reader";
GRANT SELECT (revision, sha256) ON inventory.reconciliation TO :"candidate_reader";
GRANT SELECT (committed_at) ON inventory.crawl_publication TO :"candidate_reader";
SELECT set_config('junkyard.candidate_reader', :'candidate_reader', true);
DO $$
DECLARE
  reader name := current_setting('junkyard.candidate_reader');
  visible integer;
  schema_usage boolean;
BEGIN
  SELECT count(*) INTO visible
  FROM (VALUES
    ('search.vehicle'::regclass, ARRAY['vin','search_vin','source','service','make','make_aliases','year','color','known','arrival_ts','words','card']),
    ('inventory.seed'::regclass, ARRAY['sha256']),
    ('inventory.reconciliation'::regclass, ARRAY['revision','sha256']),
    ('inventory.crawl_publication'::regclass, ARRAY['committed_at'])
  ) AS expected(rel,columns)
  CROSS JOIN LATERAL unnest(expected.columns) col
  WHERE has_column_privilege(reader, expected.rel, col, 'SELECT');
  SELECT has_schema_privilege(reader,'search','USAGE')
     AND has_schema_privilege(reader,'inventory','USAGE') INTO schema_usage;
  IF visible <> 16 OR NOT schema_usage THEN
    RAISE EXCEPTION 'Candidate reader grant verification failed: % of 16 columns, schema usage %. Apply the grant file as the migration table owner.', visible, schema_usage;
  END IF;
END
$$;
COMMIT;
