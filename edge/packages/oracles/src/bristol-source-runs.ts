export const bristolSourceRunsQuery = (from: number, end: number) =>
  `SELECT json_object('runId',s.run_id,'sourceRunId',s.id,'workflow',r.workflow_run_id,
    'startedAt',s.started_at,'completedAt',s.completed_at,'publishedAt',r.inventory_published_at,
    'status',s.status,'acceptance',s.acceptance_status,'pages',s.pages_processed,'vehicles',s.unique_vehicles)
    FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
    LEFT JOIN ingestion_run r ON r.id=s.run_id
    WHERE s.source='alshned' AND s.started_at<${end}
    AND (s.completed_at IS NULL OR s.completed_at>=${from}) LIMIT 17` as const;
