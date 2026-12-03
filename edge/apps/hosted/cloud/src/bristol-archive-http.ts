import { createHash, timingSafeEqual } from "node:crypto";
import { ByteSize, Effect, Redacted, Result } from "effect";
import {
  HttpIncomingMessage,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

const digest = (text: string) => createHash("sha256").update(text).digest();
const route = /^\/v1\/bristol-archive\/(receipt|rehearsal|day)\/([0-9a-f]{64})$/;
const mediaType = "application/octet-stream";
const headers = { "cache-control": "private, no-store" };
const empty = (status: number) => HttpServerResponse.empty({ status, headers });

type ArchiveBucket<E, R> = {
  readonly get: (
    key: string,
  ) => Effect.Effect<{ bytes(): Effect.Effect<Uint8Array, E> } | null, E, R>;
  readonly put: (
    key: string,
    bytes: ArrayBuffer,
    options: { onlyIf: { etagDoesNotMatch: "*" } },
  ) => Effect.Effect<object | null, E, R>;
};

export const serveBristolArchive = <E, R>(
  request: HttpServerRequest.HttpServerRequest,
  key: Redacted.Redacted<string>,
  bucket: ArchiveBucket<E, R>,
) =>
  Effect.gen(function* () {
    if (
      !timingSafeEqual(
        digest(request.headers.authorization ?? ""),
        digest(`Bearer ${Redacted.value(key)}`),
      )
    )
      return empty(401);

    const url = new URL(request.originalUrl);
    const match = route.exec(url.pathname);

    if (!match || url.href.includes("?") || url.href.includes("#")) return empty(404);

    const path = `bristol-backups/v2/${match[1]}/${match[2]}`;

    if (request.method === "GET") {
      const object = yield* bucket.get(path);

      if (object === null) return empty(404);

      return HttpServerResponse.uint8Array(yield* object.bytes(), {
        contentType: mediaType,
        headers,
      });
    }

    if (request.method !== "PUT") return empty(405);

    if (request.headers["content-type"]?.toLowerCase() !== mediaType) return empty(415);

    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(4)),
      Effect.result,
    );

    if (Result.isFailure(body)) {
      const reason = body.failure.reason;

      return empty(
        reason instanceof HttpServerError.RequestParseError && reason.reason === "BodyTooLarge"
          ? 413
          : 400,
      );
    }

    if (body.success.byteLength < 29) return empty(400);

    const created = yield* bucket.put(path, body.success, { onlyIf: { etagDoesNotMatch: "*" } });

    return empty(created === null ? 412 : 201);
  }).pipe(Effect.catch(() => Effect.succeed(empty(503))));
