import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { ByteSize, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { photoHash, photoSize } from "./donor-photo.ts";

export const storeDonorPhotoPath = "/internal/donor-photos/";

export interface DonorPhotoWriter {
  readonly put: (
    key: string,
    value: Uint8Array,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string };
    },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
}

function detectPhotoType(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";

  if (
    bytes.byteLength >= 8 &&
    Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return "image/png";

  return null;
}

export const storeDonorPhoto = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const hash = pathname.slice(storeDonorPhotoPath.length);

  if (!Schema.is(photoHash)(hash)) return HttpServerResponse.empty({ status: 400 });

  const request = yield* HttpServerRequest.HttpServerRequest;

  const body = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4_000_000)),
    Effect.option,
  );

  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });

  const bytes = new Uint8Array(body.value);

  if (!Schema.is(photoSize)(bytes.byteLength)) return HttpServerResponse.empty({ status: 400 });

  const contentType = detectPhotoType(bytes);

  if (!contentType) return HttpServerResponse.empty({ status: 400 });

  if (createHash("sha256").update(bytes).digest("hex") !== hash)
    return HttpServerResponse.empty({ status: 400 });

  const stored = yield* bucket
    .put("donor-photos/" + hash, bytes, { httpMetadata: { contentType } })
    .pipe(Effect.provide(RuntimeContext.phantom), Effect.option);

  if (Option.isNone(stored)) return HttpServerResponse.empty({ status: 503 });

  return HttpServerResponse.empty({
    status: 204,
    headers: { "cache-control": "private, no-store" },
  });
});
