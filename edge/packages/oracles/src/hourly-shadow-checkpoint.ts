import { IngestionSource } from "@junkyard-index/inventory/source";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { tursoReader } from "./turso-cursor.ts";

const sourceLimit = 64;
const lookbackMs = 14 * 86_400_000;
const nullableNumber = Schema.NullOr(Schema.Natural);
const sourceNames = JSON.stringify(IngestionSource.literals);

const generation = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  snapshotChangeId: nullableNumber,
  moveTaskId: nullableNumber,
  liveAt: nullableNumber,
  status: Schema.Literals(["requested", "loading", "moving", "live"]),
});

const generationFields = `json_object('id',id,'snapshotChangeId',snapshot_change_id,'moveTaskId',move_task_id,'liveAt',live_at,'status',status)`;

const SourceSample = Schema.Struct({
  source: IngestionSource,
  examined: Schema.Natural.check(Schema.isLessThanOrEqualTo(sourceLimit + 1)),
  publishedAt: nullableNumber,
  ownerHidden: Schema.Literals([0, 1]),
});

const fields = {
  capturedAt: Schema.Natural,
  sourceSamples: Schema.Array(SourceSample).check(
    Schema.makeFilter(
      (rows) =>
        rows.length === IngestionSource.literals.length &&
        new Set(rows.map((r) => r.source)).size === rows.length,
    ),
  ),
  latestPublication: Schema.NullOr(
    Schema.Struct({
      sequence: Schema.Natural,
      inventoryAt: nullableNumber,
      searchAt: nullableNumber,
    }),
  ),
  latestSearchReleaseAt: nullableNumber,
  indexVersion: nullableNumber,
  liveGeneration: Schema.NullOr(generation),
  inFlightGeneration: Schema.NullOr(generation),
  projector: Schema.NullOr(
    Schema.Struct({
      through: Schema.Natural,
      updatedAt: Schema.Natural,
      lastSuccessAt: nullableNumber,
      blockedUntil: nullableNumber,
    }),
  ),
  retainedOutboxTip: nullableNumber,
};

const RawCheckpoint = Schema.Struct(fields);

export const ShadowCheckpoint = Schema.Struct({
  ...fields,
  visibility: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("observed"),
      hiddenSources: Schema.Array(IngestionSource),
    }),
    Schema.Struct({
      status: Schema.Literal("source-lookback-truncated"),
      incompleteSources: Schema.Array(IngestionSource),
    }),
  ]),
  projection: Schema.Literals([
    "missing-checkpoint",
    "no-retained-changes",
    "retained-changes-ahead",
    "cursor-covers-retained-tip",
  ]),
  historicalRequestGeneration: Schema.Literal("unknown"),
});

// The production visibility rule uses the maximum inventory publication among accepted runs
// started in the past 14 days. Start order alone cannot identify that maximum.
const shadowCheckpointQuery = `SELECT json_object(
  'capturedAt', now_ms,
  'sourceSamples', (
    SELECT json_group_array(json_object(
      'source', src.value,
      'examined', json_extract(sample,'$.examined'),
      'publishedAt', json_extract(sample,'$.publishedAt'),
      'ownerHidden', coalesce((SELECT visibility='hidden' FROM source_control WHERE source=src.value),0)
    )) FROM (
      SELECT src.value, (
        WITH recent AS MATERIALIZED (
          SELECT run_id,acceptance_status FROM ingestion_source_run INDEXED BY ingestion_source_run_source_started_at_idx
          WHERE source=src.value AND started_at > now_ms-${lookbackMs} ORDER BY started_at DESC LIMIT ${sourceLimit + 1}
        )
        SELECT json_object('examined',count(*),
          'publishedAt',CASE WHEN count(*)<=${sourceLimit} THEN max(r.inventory_published_at) END)
        FROM recent LEFT JOIN ingestion_run r INDEXED BY ingestion_run_admin_idx
          ON recent.acceptance_status='accepted' AND r.id=recent.run_id
      ) AS sample
      FROM json_each('${sourceNames}') src LIMIT -1 OFFSET 0
    ) src
  ),
  'latestPublication', (SELECT json_object('sequence',publication_sequence,'inventoryAt',inventory_published_at,
    'searchAt',search_published_at) FROM ingestion_run INDEXED BY ingestion_run_publication_sequence_idx
    WHERE publication_sequence IS NOT NULL ORDER BY publication_sequence DESC LIMIT 1),
  'latestSearchReleaseAt', (SELECT max(search_published_at) FROM ingestion_run INDEXED BY ingestion_run_search_published_at_idx),
  'indexVersion', (SELECT version FROM search_index_schema WHERE index_name='vehicles'),
  'liveGeneration', (SELECT ${generationFields} FROM search_index_generation INDEXED BY search_index_generation_live_idx
    WHERE environment='production' AND index_name='vehicles' AND status='live'),
  'inFlightGeneration', (SELECT ${generationFields} FROM search_index_generation INDEXED BY search_index_generation_active_idx
    WHERE environment='production' AND index_name='vehicles' AND status IN ('requested','loading','moving')),
  'projector', (SELECT json_object('through',last_processed_change_id,'updatedAt',updated_at,
    'lastSuccessAt',last_success_at,'blockedUntil',blocked_until) FROM ingestion_projector_checkpoint
    WHERE name='search-projector' AND kind='outbox'),
  'retainedOutboxTip', (SELECT max(id) FROM vehicle_change_v2)
) FROM (SELECT CAST(round(unixepoch('subsec')*1000) AS INTEGER) AS now_ms)` as const;

export function classifyShadowCheckpoint(
  raw: typeof RawCheckpoint.Type,
): typeof ShadowCheckpoint.Type {
  const { sourceSamples, capturedAt, projector, retainedOutboxTip } = raw;

  const incompleteSources = sourceSamples.flatMap((s) =>
    s.examined > sourceLimit ? [s.source] : [],
  );

  const projection =
    projector === null
      ? "missing-checkpoint"
      : retainedOutboxTip === null
        ? "no-retained-changes"
        : retainedOutboxTip > projector.through
          ? "retained-changes-ahead"
          : "cursor-covers-retained-tip";

  const ownerHidden = sourceSamples.flatMap((s) => (s.ownerHidden === 1 ? [s.source] : []));
  const visibility = catalogVisibility(capturedAt, sourceSamples, ownerHidden);

  return {
    ...raw,
    historicalRequestGeneration: "unknown",
    projection,
    visibility: incompleteSources.length
      ? { status: "source-lookback-truncated", incompleteSources }
      : {
          status: "observed",
          hiddenSources: IngestionSource.literals.filter((s) => visibility.hidden.has(s)),
        },
  };
}

export const readShadowCheckpoint = Effect.gen(function* () {
  const read = yield* tursoReader;
  const frames: string[] = [];
  yield* read(shadowCheckpointQuery, "hourly search and visibility checkpoint", (value) =>
    frames.push(value),
  );

  const [raw] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.fromJsonString(RawCheckpoint)]),
  )(frames).pipe(
    Effect.mapError(
      () =>
        new CaptureFailed({
          message:
            "Invalid production search checkpoint. Verify the cursor, source registry, index schema and generation metadata.",
        }),
    ),
  );

  return classifyShadowCheckpoint(raw);
});
