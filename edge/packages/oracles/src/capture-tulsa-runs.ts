import { Effect } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [day, output, ...rest] = process.argv.slice(2);
    const start = Date.parse(day + "T00:00:00Z");
    const end = start + 86_400_000;

    if (
      !day ||
      !output ||
      rest.length ||
      !Number.isFinite(start) ||
      new Date(start).toISOString().slice(0, 10) !== day ||
      end + 800_000 > Date.now()
    )
      return yield* new CaptureFailed({
        message:
          "Pass a closed UTC dispatch day and a new private filename after the 800-second upload horizon.",
      });
    const read = yield* tursoReader;
    const rows: string[] = [];
    yield* read(
      `SELECT json_object('id',s.id,'runId',s.run_id,'workflow',r.workflow_run_id,
    'source',r.source,'schedule',r.schedule_key,'started',s.started_at,'completed',s.completed_at,
    'published',r.inventory_published_at,'status',s.status,'acceptance',s.acceptance_status,
    'pages',s.pages_processed,'vehicles',s.unique_vehicles,
    'cursor',CASE WHEN length(s.next_cursor)<=4096 THEN s.next_cursor END)
    FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
    LEFT JOIN ingestion_run r ON r.id=s.run_id WHERE s.source='chasencars'
    AND s.started_at<${end} AND (s.completed_at IS NULL OR s.completed_at>=${start}) LIMIT 17`,
      "Tulsa overlapping source publications",
      (row) => rows.push(row),
    );

    if (rows.length > 16)
      return yield* new CaptureFailed({
        message:
          "Over 16 Tulsa runs overlap the day. Inspect the indexed source ledger before continuing.",
      });
    yield* publishCapture(output, "[" + rows.join(",") + "]");
  }),
);
