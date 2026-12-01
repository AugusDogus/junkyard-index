import { Schema } from "effect";

const pypRunId = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/));

export function publicationQuery(input: string) {
  const id = Schema.decodeUnknownSync(pypRunId)(input);

  return `SELECT json_object('source',s.source,'status',s.status,'acceptance',s.acceptance_status,
    'runId',r.id,'sourceRunId',s.id,'startedAt',s.started_at,'completedAt',s.completed_at,
    'publishedAt',r.inventory_published_at,'head',s.pyp_native_receipt_head,'pages',s.pages_processed,
    'unique',s.unique_vehicles,'cursor',json(s.next_cursor),'paths',json(s.snapshot_chunks),'activeSlot',r.active_slot)
    FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
    WHERE s.id='${id}:pyp' AND r.id='${id}' AND s.source='pyp' AND s.status='success'
    AND s.acceptance_status='accepted' AND r.inventory_published_at IS NOT NULL` as const;
}
