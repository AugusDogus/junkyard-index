import { DirectoryCapture } from "@junkyard-index/inventory/directory-catalog";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const output = process.argv[2];

    if (!output)
      return yield* new CaptureFailed({
        message: "Pass a new private directory capture filename.",
      });
    const read = yield* tursoReader;
    const frames: string[] = [];

    // Accepted publication dates, yard departures, metadata and per-yard make counts
    // must all refer to one database snapshot, including during a publication.
    yield* read(
      `SELECT json_object(
    'capturedAt', CAST(round(unixepoch('subsec') * 1000) AS INTEGER),
    'checkpoint', (SELECT last_processed_change_id FROM ingestion_projector_checkpoint
                   WHERE name = 'inventory-snapshot:v4'),
    'yards', (SELECT json_group_array(json_object('source', r.source,'code',r.location_code,
      'name',r.location_name,'city',r.location_city,'state',r.state_abbr,
      'inventoryUrl',r.inventory_url,'publishedAt',r.published,'departedAt',r.departed,
      'metadata',json(CASE WHEN y.code IS NOT NULL THEN json_object('name',y.name,'city',y.city,
         'state',y.state,'operator',y.operator) END)))
      FROM (SELECT source,location_code,location_name,location_city,state_abbr,inventory_url,
              last_published_at AS published,NULL AS departed FROM yard_inventory
            UNION ALL SELECT source,location_code,location_name,location_city,state_abbr,inventory_url,
              NULL,departed_at FROM departed_yard ORDER BY state_abbr,location_name) r
      LEFT JOIN yard y ON y.source=r.source AND y.code=r.location_code),
    'counts', (SELECT json_group_array(json_object('source', source, 'code', code, 'make', make, 'count', n))
      FROM (SELECT row.value ->> 0 AS source, row.value ->> 1 AS code, row.value ->> 2 AS make,
               sum(row.value ->> 4) AS n FROM inventory_snapshot snapshot, json_each(snapshot.data) row
            WHERE snapshot.key GLOB 'v4:make-models:*' GROUP BY 1,2,3)),
    'publications', (SELECT json_group_array(json_object('source', source, 'publishedAt', published))
      FROM (SELECT s.source, max(CASE WHEN s.acceptance_status = 'accepted' THEN r.inventory_published_at END) AS published
            FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
            WHERE s.started_at > (unixepoch('subsec') - 14 * 86400) * 1000 GROUP BY +s.source)),
    'ownerHidden', (SELECT json_group_array(source) FROM source_control WHERE visibility='hidden')
  )`,
      "directory catalog",
      (frame) => frames.push(frame),
    );

    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.fromJsonString(DirectoryCapture)]),
    )(frames).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "The directory inputs do not match the expected production schema. Verify the projection checkpoint and yard rows.",
          }),
      ),
    );

    yield* publishCapture(output, JSON.stringify(capture));
    yield* Effect.logInfo("Captured yard directory", {
      checkpoint: capture.checkpoint,
      yards: capture.yards.length,
      makeGroups: capture.counts.length,
    });
  }),
);
