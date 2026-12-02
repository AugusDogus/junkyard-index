import { createHash, timingSafeEqual } from "node:crypto";
import { Effect, Option, Redacted, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import {
  archiveNativeBytes,
  readNativeBody,
  sha256 as nativeSha256,
  type NativeArchive,
} from "../native-archive/body.ts";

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

const hash = (body: string | Uint8Array) => createHash("sha256").update(body).digest();
const privateHeaders = { "cache-control": "private, no-store" };
const reject = (status: number) => HttpServerResponse.empty({ status, headers: privateHeaders });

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
    const bytes = yield* readNativeBody(request, kind === "bodies" ? 8 * 1024 * 1024 : 128 * 1024);

    if (nativeSha256(bytes) !== digest) return reject(400);
    const objectKey = "archive/pyp/" + day + "/" + runId + "/" + kind + "/" + digest;

    return yield* Effect.gen(function* () {
      if (!(yield* archiveNativeBytes(archive, objectKey, bytes, digest))) return reject(409);

      return HttpServerResponse.empty({
        status: 204,
        headers: { ...privateHeaders, etag: '"' + digest + '"' },
      });
    }).pipe(Effect.catch(() => Effect.succeed(reject(503))));
  }).pipe(Effect.catch((status) => Effect.succeed(reject(status))));
}
