// Select the two publications from covering indexes before reading their wide cursors.
export const caltonOrdinaryQuery = (from: number, until: number) =>
  `SELECT json_object(
    'day', strftime('%Y-%m-%d', ${from} / 1000, 'unixepoch'),
    'current', json(current),
    'previous', json(previous)
  ) FROM (
    WITH accepted AS MATERIALIZED (
      SELECT s.id, r.schedule_key schedule, s.started_at started, r.inventory_published_at published
      FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
      JOIN ingestion_run r ON r.id = s.run_id
      WHERE s.source = 'calton' AND s.started_at >= ${from - 7 * 86400000} AND s.started_at < ${until}
        AND s.status = 'success' AND s.acceptance_status = 'accepted' AND r.inventory_published_at IS NOT NULL
    ), current_day AS (
      SELECT * FROM accepted WHERE schedule = strftime('%Y-%m-%d', ${from} / 1000, 'unixepoch')
      LIMIT 2
    ), predecessor AS (
      SELECT * FROM accepted WHERE published = (
        SELECT max(published) FROM accepted WHERE published < (SELECT min(started) FROM current_day)
      )
      LIMIT 2
    ), selected AS (
      SELECT 'current' kind, * FROM current_day
      UNION ALL
      SELECT 'previous' kind, * FROM predecessor
    ), receipts AS MATERIALIZED (
      SELECT kind, json_object(
        'source', s.source, 'sourceRunId', s.id, 'runId', s.run_id,
        'schedule', selected.schedule, 'startedAt', selected.started, 'completedAt', s.completed_at,
        'publishedAt', selected.published, 'status', s.status, 'acceptance', s.acceptance_status,
        'accepted', s.unique_vehicles, 'pages', s.pages_processed,
        'cursorPhase', json_extract(s.next_cursor, '$.phase'),
        'cursorPages', json_extract(s.next_cursor, '$.requests'),
        'cursorDay', json_extract(s.next_cursor, '$.census.day')
      ) evidence
      FROM selected JOIN ingestion_source_run s ON s.id = selected.id
    )
    SELECT (SELECT json_group_array(json(evidence)) FROM receipts WHERE kind = 'current') current,
      (SELECT json_group_array(json(evidence)) FROM receipts WHERE kind = 'previous') previous
  )` as const;
