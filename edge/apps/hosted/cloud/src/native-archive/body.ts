import { createHash } from "node:crypto";
import { Effect, Stream } from "effect";
import type { HttpServerRequest } from "effect/http";

export interface NativeArchive<E> {
  createIfAbsent: (key: string, bytes: Uint8Array) => Effect.Effect<void, E>;
  readIfSize: (key: string, size: number) => Effect.Effect<Uint8Array | null, E>;
}

export function readNativeBody(request: HttpServerRequest.HttpServerRequest, limit: number) {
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

export const sha256 = (body: string | Uint8Array) =>
  createHash("sha256").update(body).digest("hex");

// An R2 conditional put can report the same result for a new write and a
// conflicting object. Always prove the stored value before acknowledging it.
export function archiveNativeBytes<E>(
  archive: NativeArchive<E>,
  path: string,
  bytes: Uint8Array,
  digest: string,
) {
  return Effect.gen(function* () {
    yield* archive.createIfAbsent(path, bytes);
    const stored = yield* archive.readIfSize(path, bytes.byteLength);

    return stored !== null && stored.byteLength === bytes.byteLength && sha256(stored) === digest;
  });
}
