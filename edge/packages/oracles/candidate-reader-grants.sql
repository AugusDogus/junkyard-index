-- Run as the migration owner of the target schemas and tables. The pool's
-- SQL-managed login must already exist on this project database.
BEGIN;
GRANT USAGE ON SCHEMA search, inventory TO jyi_buyer_witness_dec01;
GRANT SELECT (vin, search_vin, source, service, make, make_aliases, year,
  color, known, arrival_ts, words, card)
  ON search.vehicle TO jyi_buyer_witness_dec01;
GRANT SELECT (sha256) ON inventory.seed TO jyi_buyer_witness_dec01;
GRANT SELECT (revision, sha256) ON inventory.reconciliation TO jyi_buyer_witness_dec01;
GRANT SELECT (committed_at) ON inventory.crawl_publication TO jyi_buyer_witness_dec01;
DO $$
DECLARE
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
  WHERE has_column_privilege('jyi_buyer_witness_dec01', expected.rel, col, 'SELECT');
  SELECT has_schema_privilege('jyi_buyer_witness_dec01','search','USAGE')
     AND has_schema_privilege('jyi_buyer_witness_dec01','inventory','USAGE') INTO schema_usage;
  IF visible <> 16 OR NOT schema_usage THEN
    RAISE EXCEPTION 'Candidate reader grant verification failed: % of 16 columns, schema usage %. Apply the grant file as the migration table owner.', visible, schema_usage;
  END IF;
END
$$;
COMMIT;
