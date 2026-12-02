import { Config, Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { cursorReader } from "./turso-cursor.ts";

export const pypRunId = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/));
export const pypDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const pypDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

const cursor = Schema.Struct({
  source: Schema.Literal("pyp"),
  storeCodes: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(20)),
  storeIndex: Schema.Natural,
  page: Schema.Literal(0),
});

const PypPublication = Schema.Struct({
  source: Schema.Literal("pyp"),
  status: Schema.Literal("success"),
  acceptance: Schema.Literal("accepted"),
  runId: pypRunId,
  sourceRunId: Schema.NonEmptyString,
  workflowRunId: Schema.NullOr(Schema.NonEmptyString),
  startedAt: Schema.Natural,
  completedAt: Schema.Natural,
  publishedAt: Schema.Natural,
  head: pypDigest,
  pages: Schema.Natural,
  unique: Schema.Natural,
  cursor,
  paths: Schema.Array(Schema.NonEmptyString),
  activeSlot: Schema.NullOr(Schema.Int),
});

export type PypPublication = typeof PypPublication.Type;

export function publicationQuery(input: string, storage: "cursor" | "column" = "cursor") {
  const id = Schema.decodeUnknownSync(pypRunId)(input);

  const head =
    storage === "column"
      ? "s.pyp_native_receipt_head"
      : "json_extract(s.next_cursor, '$.nativeReceiptHead')";

  return `SELECT json_object('source',s.source,'status',s.status,'acceptance',s.acceptance_status,
    'runId',r.id,'workflowRunId',r.workflow_run_id,'sourceRunId',s.id,'startedAt',s.started_at,'completedAt',s.completed_at,
    'publishedAt',r.inventory_published_at,'head',${head},'pages',s.pages_processed,
    'unique',s.unique_vehicles,'cursor',json_set(s.next_cursor,'$.source',s.source),'paths',json(s.snapshot_chunks),'activeSlot',r.active_slot)
    FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
    WHERE s.id='${id}:pyp' AND r.id='${id}' AND s.source='pyp' AND s.status='success'
    AND s.acceptance_status='accepted' AND r.inventory_published_at IS NOT NULL` as const;
}

export const readPypPublication = Effect.gen(function* () {
  const read = cursorReader(
    new URL("https://junkyardindex-augusdogus.aws-us-east-1.turso.io"),
    yield* Config.Redacted("PYP_CLOSE_TURSO_READ_TOKEN"),
  );

  const storage = yield* Config.schema(
    Schema.Literals(["cursor", "column"]),
    "PYP_CLOSE_HEAD_STORAGE",
  ).pipe(Config.withDefault("cursor" as const));

  return (id: string) =>
    Effect.gen(function* () {
      const rows: string[] = [];

      yield* read(publicationQuery(id, storage), "one accepted PYP publication", (row) => {
        rows.push(row);
      });

      const [publication] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.fromJsonString(PypPublication)]),
      )(rows).pipe(
        Effect.mapError(
          () =>
            new CaptureFailed({
              message:
                "No unique accepted PYP source row with a winning receipt head. Check the ordinary run UUID, acceptance, and migration.",
            }),
        ),
      );

      return publication;
    });
});
