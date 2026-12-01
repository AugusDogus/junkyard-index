import { createHash, timingSafeEqual } from "node:crypto";
import { Effect, Option, Redacted, Schema, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const route = Schema.Tuple([
  Schema.Literal(""),
  Schema.Literal("v1"),
  Schema.Literal("pyp"),
  Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/)),
  Schema.Literals(["bodies", "checkpoints"]),
  sha256,
]);

interface NativeArchive<E> {
  createIfAbsent: (key: string, bytes: Uint8Array) => Effect.Effect<void, E>;
  readIfSize: (key: string, size: number) => Effect.Effect<Uint8Array | null, E>;
}

const hash = (body: string | Uint8Array) => createHash("sha256").update(body).digest();
const privateHeaders = { "cache-control": "private, no-store" };
const reject = (status: number) => HttpServerResponse.empty({ status, headers: privateHeaders });

function readBody(request: HttpServerRequest.HttpServerRequest, limit: number) {
  return Effect.gen(function* () {
    const header = request.headers["content-length"];
    const declared = header === undefined ? null : Number(header);

    if (header !== undefined && (!/^\d+$/.test(header) || declared === 0))
      return yield* Effect.fail(400);

    if (declared !== null && declared > limit) return yield* Effect.fail(413);
    let body = new Uint8Array(declared ?? 0);
    let bytes = 0;

    yield* request.stream.pipe(
      Stream.mapError(() => 400),
      Stream.runForEach((part) => {
        const end = bytes + part.byteLength;

        if (end > limit) return Effect.fail(413);

        if (declared !== null && end > declared) return Effect.fail(400);

        if (end > body.byteLength) {
          const grown = new Uint8Array(Math.min(limit, Math.max(4096, body.byteLength * 2, end)));
          grown.set(body);
          body = grown;
        }

        body.set(part, bytes);
        bytes = end;

        return Effect.void;
      }),
    );

    if (bytes === 0 || (declared !== null && bytes !== declared)) return yield* Effect.fail(400);

    return body.subarray(0, bytes);
  });
}

export function receivePypNative<E>(
  request: HttpServerRequest.HttpServerRequest,
  key: Redacted.Redacted<string>,
  archive: NativeArchive<E>,
) {
  return Effect.gen(function* () {
    const url = new URL(request.originalUrl);
    const path = Schema.decodeUnknownOption(route)(url.pathname.split("/"));

    if (request.method !== "PUT" || url.href !== url.origin + url.pathname || Option.isNone(path))
      return reject(404);
    const [, , , day, runId, kind, digest] = path.value;
    const start = Date.parse(day + "T00:00:00Z");

    if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== day)
      return reject(404);

    if (
      !timingSafeEqual(
        hash(request.headers.authorization ?? ""),
        hash("Bearer " + Redacted.value(key)),
      )
    )
      return reject(401);
    const bytes = yield* readBody(request, kind === "bodies" ? 8 * 1024 * 1024 : 128 * 1024);

    if (hash(bytes).toString("hex") !== digest) return reject(400);
    const objectKey = "archive/pyp/" + day + "/" + runId + "/" + kind + "/" + digest;

    return yield* Effect.gen(function* () {
      yield* archive.createIfAbsent(objectKey, bytes);
      const stored = yield* archive.readIfSize(objectKey, bytes.byteLength);

      if (
        !stored ||
        stored.byteLength !== bytes.byteLength ||
        hash(stored).toString("hex") !== digest
      )
        return reject(409);

      return HttpServerResponse.empty({
        status: 204,
        headers: { ...privateHeaders, etag: '"' + digest + '"' },
      });
    }).pipe(Effect.catch(() => Effect.succeed(reject(503))));
  }).pipe(Effect.catch((status) => Effect.succeed(reject(status))));
}
