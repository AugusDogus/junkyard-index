import { RegionCapture } from "@junkyard-index/inventory/region-directory";
import { ChainCapture } from "@junkyard-index/inventory/chain-directory";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [output, mode] = process.argv.slice(2);

    if (mode !== undefined && mode !== "--regions")
      return yield* new CaptureFailed({
        message: "Use --regions to include weekly arrival inputs.",
      });

    if (!output)
      return yield* new CaptureFailed({
        message: "Pass a new private chain directory capture filename.",
      });
    const read = yield* tursoReader;
    const frames: string[] = [];

    // Accepted publication dates, last live checks, metadata and per-yard counts
    // must all refer to one database snapshot, including during a publication.
    yield* read(
      `SELECT json_object(
    'capturedAt', CAST(round(unixepoch('subsec') * 1000) AS INTEGER),
    'yards', (SELECT json_group_array(json(row)) FROM (
      SELECT json_object(
        'source',r.source,'code',r.location_code,'name',r.location_name,'city',r.location_city,
        'state',r.state_abbr,'inventoryUrl',r.inventory_url,'count',r.vehicle_count,
        'check',json(CASE WHEN c.source IS NOT NULL THEN json_object('at',c.last_checked_at) END),
        'metadata',json(CASE WHEN y.source IS NOT NULL THEN json_object('name',y.name,'city',y.city,
          'state',y.state,'operator',y.operator) END)) AS row
      FROM yard_inventory r LEFT JOIN yard y ON y.source=r.source AND y.code=r.location_code
      LEFT JOIN yard_check c ON c.source=r.source AND c.location_code=r.location_code
      ORDER BY r.state_abbr,r.location_name)),
    'publications', (SELECT json_group_array(json_object('source', source, 'publishedAt', published))
      FROM (SELECT s.source, max(CASE WHEN s.acceptance_status = 'accepted' THEN r.inventory_published_at END) AS published
            FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
            WHERE s.started_at > (unixepoch('subsec') - 14 * 86400) * 1000 GROUP BY +s.source)),
    ${
      mode === "--regions"
        ? `'arrivals', (SELECT json_group_array(json_object(
      'source',source,'state',state_abbr,'available',available_date,'observed',observed_arrival_at,'count',vehicle_count)) FROM state_recent_arrival),`
        : ""
    }
    'ownerHidden', (SELECT json_group_array(source) FROM source_control WHERE visibility='hidden')
  )`,
      "chain directory",
      (frame) => frames.push(frame),
    );

    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.fromJsonString(mode === "--regions" ? RegionCapture : ChainCapture)]),
    )(frames).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "The directory inputs do not match the expected production schema. Verify the live yard rows and accepted publication dates.",
          }),
      ),
    );

    yield* publishCapture(output, JSON.stringify(capture));
    yield* Effect.logInfo("Captured chain directory inputs", {
      yards: capture.yards.length,
      publications: capture.publications.length,
    });
  }),
);
