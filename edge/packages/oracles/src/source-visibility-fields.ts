// Keep the directory and the compact authority capture on the same accepted-run definition.
export const sourceVisibilityFields = `'publications', (SELECT json_group_array(json_object('source', source, 'publishedAt', published))
      FROM (SELECT s.source, max(CASE WHEN s.acceptance_status = 'accepted' THEN r.inventory_published_at END) AS published
            FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
            WHERE s.started_at > (unixepoch('subsec') - 14 * 86400) * 1000 GROUP BY +s.source)),
    'ownerHidden', (SELECT json_group_array(source) FROM source_control WHERE visibility='hidden')`;
