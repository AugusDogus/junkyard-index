import { Effect, Option, Schema, Result } from "effect";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import {
  archiveNativeBytes,
  readNativeBody,
  sha256,
  type NativeArchive,
} from "../native-archive/body.ts";
import { uuid, digest } from "../native-archive/contract.ts";

const fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]+$/));
const cursor = Schema.String.check(Schema.isPattern(/^e1-[a-f0-9]+$/));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const stack = Schema.Literals(["vercel", "cloudflare"]);

const chunkRef = Schema.Struct({
  sha256: digest,
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 131072 })),
});

const receiptChunk = Schema.Struct({
  version: Schema.Literal(1),
  runId: uuid,
  schedule: day,
  senders: Schema.Record(Schema.String, stack),
  reportIds: Schema.Array(uuid).check(Schema.isMaxLength(256)),
  seed: Schema.optional(
    Schema.NullOr(Schema.Struct({ path: Schema.String, stateHash: fingerprint })),
  ),
  before: cursor,
  after: cursor,
  beforeState: Schema.NullOr(fingerprint),
  afterState: Schema.NullOr(fingerprint),
  runKind: Schema.Literals(["cold", "recovery", "incremental"]),
  phase: Schema.Literals(["opening", "closing", "ready", "complete"]),
  completed: Schema.Array(
    Schema.Union([
      Schema.Struct({
        code: Schema.String,
        accepted: Schema.Int,
        deferred: Schema.optional(Schema.Int),
      }),
      Schema.Struct({ code: Schema.String, blocked: Schema.String }),
    ]),
  ).check(Schema.isMaxLength(9)),
  attempts: Schema.Array(
    Schema.Struct({
      position: Schema.Natural,
      stack,
      yard: Schema.String,
      url: Schema.String,
      day,
      attemptId: uuid,
      logicalKeySha256: digest,
      status: Schema.Int,
      sha256: Schema.NullOr(digest),
    }),
  ).check(Schema.isMaxLength(64)),
});

const chunkKey = (runId: string, hash: string) => "archive/urgiis/v1/" + runId + "/chunks/" + hash;

const publishedUrgiis = Schema.Struct({
  version: Schema.Literal(1),
  runId: uuid,
  schedule: day,
  startedAt: Schema.Natural,
  completedAt: Schema.Natural,
  publishedAt: Schema.Natural,
  initial: cursor,
  terminal: cursor,
  stateHash: fingerprint,
  censusSha256: digest,
  freshPages: Schema.Record(Schema.String, digest),
  completed: receiptChunk.fields.completed,
  refs: Schema.Array(chunkRef).check(Schema.isMinLength(1), Schema.isMaxLength(30000)),
});

const publishedKey = (runId: string) => "archive/urgiis/v1/" + runId + "/published";

export function storeUrgiisChunk<E>(
  request: HttpServerRequest.HttpServerRequest,
  archive: NativeArchive<E>,
  published: boolean,
) {
  const reply = (status: number) =>
    HttpServerResponse.empty({ status, headers: { "cache-control": "private, no-store" } });

  return Effect.gen(function* () {
    const raw = yield* readNativeBody(request, published ? 4 * 1024 * 1024 : 131072).pipe(
      Effect.result,
    );

    if (Result.isFailure(raw)) return reply(raw.failure);
    const bytes = raw.success;
    const hash = sha256(bytes);

    if (request.headers["x-urgiis-sha256"] !== hash) return reply(400);

    const text = new TextDecoder().decode(bytes);
    const strict = { onExcessProperty: "error" } as const;

    const key = published
      ? Schema.decodeUnknownOption(
          Schema.fromJsonString(publishedUrgiis),
          strict,
        )(text).pipe(Option.map((v) => publishedKey(v.runId)))
      : Schema.decodeUnknownOption(
          Schema.fromJsonString(receiptChunk),
          strict,
        )(text).pipe(Option.map((v) => chunkKey(v.runId, hash)));

    if (Option.isNone(key)) return reply(400);

    if (!(yield* archiveNativeBytes(archive, key.value, bytes, hash))) return reply(409);

    return HttpServerResponse.empty({
      status: 204,
      headers: { "cache-control": "private, no-store", etag: '"' + hash + '"' },
    });
  }).pipe(Effect.catch(() => Effect.succeed(reply(503))));
}
