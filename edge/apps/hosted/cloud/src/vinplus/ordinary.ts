import { createHash } from "node:crypto";
import { Config, Effect, Redacted, Schema } from "effect";
import { VINPLUS_MAX_ARCHIVE_BYTES } from "@junkyard-index/crawlers/vinplus-archive";
import { VinplusPublication } from "./publication.ts";

const accepted = Schema.Struct({
  legacyRunId: VinplusPublication.fields.legacyRunId,
  startedAt: VinplusPublication.fields.startedAt,
  commitStartedAt: VinplusPublication.fields.startedAt,
  publishedAt: VinplusPublication.fields.startedAt,
  pages: VinplusPublication.fields.pages,
  accepted: VinplusPublication.fields.accepted,
  recordsProcessed: VinplusPublication.fields.recordsProcessed,
  recordsRejected: VinplusPublication.fields.recordsRejected,
  duplicateVehicles: VinplusPublication.fields.duplicateVehicles,
});

export type VinplusOrdinary = typeof accepted.Type;

const hrana = Schema.fromJsonString(
  Schema.Struct({
    results: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal("ok"),
        response: Schema.Struct({
          type: Schema.Literal("execute"),
          result: Schema.Struct({
            affected_row_count: Schema.Literal(0),
            rows: Schema.Array(
              Schema.Array(
                Schema.Struct({ type: Schema.Literal("text"), value: Schema.String }),
              ).check(Schema.isBetweenLength(1, 2)),
            ).check(Schema.isMaxLength(2)),
          }),
        }),
      }),
      Schema.Struct({
        type: Schema.Literal("ok"),
        response: Schema.Struct({ type: Schema.Literal("close") }),
      }),
    ]),
  }),
);

class VinplusOrdinaryError extends Schema.TaggedError<VinplusOrdinaryError>()(
  "VinplusOrdinaryError",
  { message: Schema.String },
) {}

export const ordinaryError = (message: string) => new VinplusOrdinaryError({ message });

export const vinplusSchedule = Config.Boolean("VINPLUS_ORDINARY_SCHEDULE").pipe(
  Config.withDefault(false),
);

export const vinplusRuntimeSchedule = Config.schema(
  Schema.Literals(["disabled", "ordinary"]),
  "VINPLUS_ORDINARY_MODE",
).pipe(
  Config.withDefault("disabled"),
  Effect.map((mode) => mode === "ordinary"),
);

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const bytes = (value: string) => Buffer.byteLength(value);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

export function vinplusOrdinaryIdentity(row: VinplusOrdinary) {
  const hex = sha("vinplus-ordinary-v1/" + row.legacyRunId);
  const runId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;

  return { day: day(row.startedAt), runId };
}

function ordinaryRelease(row: VinplusOrdinary, archiveDigest: string): VinplusPublication {
  const { commitStartedAt, publishedAt, ...accounting } = row;

  return {
    ...vinplusOrdinaryIdentity(row),
    source: "vinplus",
    archiveDigest,
    ...accounting,
    ordinaryClock: { commitStartedAt, publishedAt },
  };
}

const columns = `json_object('legacyRunId',s.run_id,'startedAt',s.started_at,'commitStartedAt',r.commit_started_at,
  'publishedAt',r.inventory_published_at,'pages',s.pages_processed,'accepted',s.unique_vehicles,
  'recordsProcessed',s.vehicles_processed,'recordsRejected',s.rejected_vehicles,'duplicateVehicles',s.duplicate_vehicles)`;

const publication = `FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
  WHERE s.source='vinplus' AND s.acceptance_status='accepted' AND s.status='success'
  AND r.inventory_outcome IN ('published','published_degraded') AND r.inventory_published_at IS NOT NULL
  AND EXISTS (WITH RECURSIVE entry(i) AS (
    SELECT 0 WHERE json_type(r.accepted_sources)='array' AND json_array_length(r.accepted_sources) BETWEEN 1 AND 128
    UNION ALL SELECT i+1 FROM entry WHERE i+1<json_array_length(r.accepted_sources))
    SELECT 1 FROM entry WHERE json_extract(r.accepted_sources,'$['||i||']')=s.source)`;

const findOrdinaryVinplus = `SELECT ${columns} ${publication}
  AND s.started_at>=? AND r.inventory_published_at>? ORDER BY s.started_at,r.publication_sequence LIMIT 2`;

const readOrdinaryVinplus = `SELECT ${columns},s.next_cursor ${publication}
  AND s.run_id=? AND json_extract(CASE WHEN json_valid(s.next_cursor) THEN s.next_cursor END,'$.phase')='complete'
  AND length(CAST(s.next_cursor AS BLOB)) BETWEEN 1 AND ${VINPLUS_MAX_ARCHIVE_BYTES}`;

async function readBounded(body: ReadableStream<Uint8Array>, max: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) return raw + decoder.decode();
      size += value.length;

      if (size > max) throw Error("Turso response exceeds its byte bound.");
      raw += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function reader(
  url: URL,
  token: string,
  transport: (url: URL, init: RequestInit) => Promise<Response>,
) {
  return (
    sql: string,
    args: readonly { type: "text" | "integer"; value: string }[],
    limit: number,
  ) =>
    Effect.gen(function* () {
      const raw = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await transport(url, {
            method: "POST",
            redirect: "manual",
            signal,
            headers: { "content-type": "application/json", authorization: "Bearer " + token },
            body: JSON.stringify({
              requests: [
                { type: "execute", stmt: { sql, args, want_rows: true } },
                { type: "close" },
              ],
            }),
          });

          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw Error("Turso returned no readable SELECT result.");
          }

          return readBounded(response.body, limit);
        },
        catch: () =>
          ordinaryError(
            "VinPlus read-only Turso SELECT could not complete within its response bound.",
          ),
      });

      const value = yield* Schema.decodeUnknownEffect(hrana)(raw).pipe(
        Effect.mapError(() =>
          ordinaryError("VinPlus read-only Turso SELECT returned invalid results."),
        ),
      );

      return value.results[0].response.result.rows.map((row) => row.map((cell) => cell.value));
    }).pipe(
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () => Effect.fail(ordinaryError("VinPlus Turso SELECT timed out.")),
      }),
    );
}

export function ordinaryVinplusReader(
  address: string,
  token: string,
  transport: (url: URL, init: RequestInit) => Promise<Response> = fetch,
) {
  const url = URL.parse(address.replace(/^libsql:/u, "https:"));

  if (
    !url ||
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".turso.io") ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !token
  )
    return Effect.fail(
      ordinaryError("Configure the approved HTTPS Turso origin and its read-only token."),
    );
  const query = reader(new URL("/v2/pipeline", url), token, transport);

  const decode = <S extends Schema.Top>(schema: S, raw: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(raw).pipe(
      Effect.mapError(() =>
        ordinaryError(
          "VinPlus accepted ordinary metadata is invalid or the terminal cursor expired.",
        ),
      ),
    );

  return Effect.succeed({
    next: (earliestStart: number, after: number) =>
      Effect.gen(function* () {
        const found = yield* query(
          findOrdinaryVinplus,
          [earliestStart, after].map((n) => ({ type: "integer", value: String(n) })),
          16_384,
        );

        const [[first] = [], [second] = []] = found;

        if (first === undefined) return null;
        const previous = yield* decode(accepted, first);

        if (
          second !== undefined &&
          day((yield* decode(accepted, second)).startedAt) === day(previous.startedAt)
        )
          return yield* ordinaryError(
            "Two VinPlus ordinary acceptances share a UTC source day. Resolve its publication owner before replay.",
          );

        if (
          previous.startedAt > previous.commitStartedAt ||
          previous.commitStartedAt > previous.publishedAt
        )
          return yield* ordinaryError("VinPlus accepted ordinary clocks are out of order.");

        return previous;
      }),
    archive: (row: VinplusOrdinary) =>
      Effect.gen(function* () {
        const result = yield* query(
          readOrdinaryVinplus,
          [{ type: "text", value: row.legacyRunId }],
          2 * VINPLUS_MAX_ARCHIVE_BYTES + 16_384,
        );

        const [[first, raw] = [], ...rest] = result;

        if (first === undefined || raw === undefined || rest.length !== 0)
          return yield* ordinaryError(
            "VinPlus winning archive expired, is missing, or exceeds retention bounds. Hold publication without recrawling.",
          );
        const selected = yield* decode(accepted, first);

        if (
          JSON.stringify(selected) !== JSON.stringify(row) ||
          bytes(raw) > VINPLUS_MAX_ARCHIVE_BYTES
        )
          return yield* ordinaryError(
            "VinPlus ordinary acceptance changed between lookup and archive retention.",
          );

        return { release: ordinaryRelease(row, sha(raw)), raw };
      }),
  });
}

export const configuredOrdinaryVinplusReader = Effect.gen(function* () {
  const address = yield* Config.String("VINPLUS_ORDINARY_TURSO_URL");
  const secret = yield* Config.Redacted("VINPLUS_ORDINARY_TURSO_READ_TOKEN");

  return yield* ordinaryVinplusReader(address, Redacted.value(secret));
});
