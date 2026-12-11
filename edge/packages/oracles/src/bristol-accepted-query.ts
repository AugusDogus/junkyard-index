// If the bound is reached, the capture refuses the result. A run started earlier
// can publish later, so limiting by start time cannot establish the latest commit.
export const bristolAcceptedQuery =
  `SELECT json_object('examined', examined, 'latest', json(latest)) FROM (
  WITH candidates AS MATERIALIZED (
    SELECT s.id,s.run_id,s.source,s.status,s.acceptance_status,s.unique_vehicles,
      r.inventory_published_at AS published_at
    FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
    LEFT JOIN ingestion_run r ON r.id=s.run_id
    WHERE s.source='alshned' LIMIT 257
  ), published AS (
    SELECT * FROM candidates WHERE status='success' AND acceptance_status='accepted' AND published_at IS NOT NULL
  )
  SELECT (SELECT count(*) FROM candidates) AS examined,
    (SELECT json_group_array(json_object('source',source,'runId',run_id,'sourceRunId',id,
      'status',status,'acceptanceStatus',acceptance_status,'publishedAt',published_at,'uniqueVehicles',unique_vehicles))
      FROM (SELECT * FROM published WHERE published_at=(SELECT max(published_at) FROM published) LIMIT 2)) AS latest
)` as const;
