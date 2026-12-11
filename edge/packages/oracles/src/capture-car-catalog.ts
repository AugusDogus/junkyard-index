import { Effect, Schema } from "effect";
import { CarCatalogCapture } from "@junkyard-index/inventory/car-catalog-capture";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const output = process.argv[2];

    if (!output)
      return yield* new CaptureFailed({ message: "Pass a new private catalog filename." });
    const read = yield* tursoReader;
    const frames: string[] = [];

    // A single statement pins stored rollups, the projection checkpoint, admin
    // visibility and accepted source publications to the same Turso read snapshot.
    yield* read(
      `SELECT json_object(
    'capturedAt', CAST(round(unixepoch('subsec') * 1000) AS INTEGER),
    'checkpoint', (SELECT last_processed_change_id FROM ingestion_projector_checkpoint
                   WHERE name = 'inventory-snapshot:v4'),
    'counts', (SELECT json_group_array(json_object(
      'source', source, 'make', make, 'model', model, 'count', vehicles))
      FROM (SELECT row.value ->> 0 AS source, row.value ->> 2 AS make,
                   row.value ->> 3 AS model, sum(row.value ->> 4) AS vehicles
            FROM inventory_snapshot snapshot, json_each(snapshot.data) row
            WHERE snapshot.key GLOB 'v4:make-models:*' GROUP BY 1,2,3)),
    'publications', (SELECT json_group_array(json_object('source', source, 'publishedAt', published))
      FROM (SELECT s.source, max(CASE WHEN s.acceptance_status = 'accepted'
                             THEN r.inventory_published_at END) AS published
            FROM ingestion_source_run s JOIN ingestion_run r ON r.id = s.run_id
            WHERE s.started_at > (unixepoch('subsec') - 14 * 86400) * 1000 GROUP BY +s.source)),
    'ownerHidden', (SELECT json_group_array(source) FROM source_control WHERE visibility = 'hidden')
  )`,
      "cars catalog",
      (frame) => frames.push(frame),
    );

    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.fromJsonString(CarCatalogCapture)]),
    )(frames).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "The production cars snapshot, checkpoint or source publications are missing or invalid. Check the active projection version before replay.",
          }),
      ),
    );

    yield* publishCapture(output, JSON.stringify(capture));

    yield* Effect.logInfo("Captured production car catalog", {
      checkpoint: capture.checkpoint,
      rows: capture.counts.length,
      sources: capture.publications.length,
    });
  }),
);
