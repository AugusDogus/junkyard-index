import { z } from "zod/v4";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { InventoryStaleness } from "~/lib/inventory-staleness";

const sourceLimit = 64,
  lookbackMs = 14 * 86400000;
const sourceNames = JSON.stringify(INGESTION_SOURCES);
const n = z.number().int().nonnegative();
const time = n.nullable();
const generation = z.strictObject({
  id: z.uuid(),
  snapshotChangeId: time,
  moveTaskId: time,
  liveAt: time,
  status: z.enum(["requested", "loading", "moving", "live"]),
});
const generationFields = `json_object('id',id,'snapshotChangeId',snapshot_change_id,'moveTaskId',move_task_id,'liveAt',live_at,'status',status)`;
const checkpoint = z.strictObject({
  capturedAt: n,
  sourceSamples: z
    .array(
      z.strictObject({
        source: z.enum(INGESTION_SOURCES),
        examined: n.max(sourceLimit + 1),
        ownerHidden: z.union([z.literal(0), z.literal(1)]),
        publishedAt: time,
      }),
    )
    .length(INGESTION_SOURCES.length),
  latestPublication: z
    .strictObject({ sequence: n, inventoryAt: time, searchAt: time })
    .nullable(),
  latestSearchReleaseAt: time,
  indexVersion: time,
  liveGeneration: generation.nullable(),
  inFlightGeneration: generation.nullable(),
  projector: z
    .strictObject({
      through: n,
      updatedAt: n,
      lastSuccessAt: time,
      blockedUntil: time,
    })
    .nullable(),
  retainedOutboxTip: time,
});
export const shadowCheckpointQuery = `SELECT json_object(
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

export function projectCheckpoint(value: unknown) {
  const raw = checkpoint.parse(value);
  const samples = raw.sourceSamples;
  if (new Set(samples.map((r) => r.source)).size !== INGESTION_SOURCES.length)
    throw Error("Incomplete source coverage");
  const incomplete = samples
    .filter((r) => r.examined > sourceLimit)
    .map((r) => r.source);
  const seen = new Map(samples.map((r) => [r.source, r.publishedAt]));
  const hidden = new Set([
    ...samples.filter((r) => r.ownerHidden === 1).map((r) => r.source),
    ...InventoryStaleness.hiddenSources(seen, raw.capturedAt),
  ]);
  return {
    ...raw,
    visibility: incomplete.length
      ? { status: "source-lookback-truncated", incompleteSources: incomplete }
      : {
          status: "observed",
          hiddenSources: INGESTION_SOURCES.filter((s) => hidden.has(s)),
        },
    historicalRequestGeneration: "unknown",
    projection:
      raw.projector === null
        ? "missing-checkpoint"
        : raw.retainedOutboxTip === null
          ? "no-retained-changes"
          : raw.retainedOutboxTip > raw.projector.through
            ? "retained-changes-ahead"
            : "cursor-covers-retained-tip",
  };
}
