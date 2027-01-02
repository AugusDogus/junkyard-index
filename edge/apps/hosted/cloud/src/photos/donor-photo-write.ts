import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { ByteSize, Effect, Option, Schema } from "effect";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import { retrySiteAssetRead } from "../infrastructure/site-asset.ts";
import { parseMirroredPhotoSegments, photoHash, photoSize, photoType } from "./donor-photo.ts";

export const storeDonorPhotoPath = "/internal/donor-photos/";
export const storeMirroredPhotoPath = "/internal/mirrored-photos/";
export const storeDonorPhotoReferencePath = "/internal/donor-photo-references/";

export interface DonorPhotoWriter {
  readonly put: (
    key: string,
    value: Uint8Array,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string };
    },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
  readonly get?: (key: string) => Effect.Effect<
    {
      readonly size: number;
      readonly httpMetadata?: { readonly contentType?: string };
      readonly bytes: () => Effect.Effect<Uint8Array, unknown, RuntimeContext>;
      readonly text: () => Effect.Effect<string, unknown, RuntimeContext>;
    } | null,
    unknown,
    RuntimeContext
  >;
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

const writeVerifiedPhoto = Effect.fnUntraced(function* (
  r2Key: string,
  hash: string,
  bucket: DonorPhotoWriter,
) {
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
    .put(r2Key, bytes, { httpMetadata: { contentType } })
    .pipe(Effect.provide(RuntimeContext.phantom), Effect.option);

  if (Option.isNone(stored)) return HttpServerResponse.empty({ status: 503 });

  return HttpServerResponse.empty({
    status: 204,
    headers: { "cache-control": "private, no-store" },
  });
});

const readStoredPhotoKey = Effect.fnUntraced(function* (r2Key: string, bucket: DonorPhotoWriter) {
  const read = bucket.get;

  if (!read) return HttpServerResponse.empty({ status: 503 });

  const loaded = yield* retrySiteAssetRead(
    Effect.gen(function* () {
      const object = yield* read(r2Key).pipe(Effect.provide(RuntimeContext.phantom));

      if (object === null) return null;

      const contentType = object.httpMetadata?.contentType;

      if (!Schema.is(photoSize)(object.size) || !Schema.is(photoType)(contentType))
        return "invalid" as const;

      const bytes = yield* object.bytes().pipe(Effect.provide(RuntimeContext.phantom));

      return { contentType, bytes };
    }),
  ).pipe(Effect.option);

  if (Option.isNone(loaded)) return HttpServerResponse.empty({ status: 503 });

  if (loaded.value === null)
    return HttpServerResponse.empty({
      status: 404,
      headers: { "cache-control": "private, no-store" },
    });

  if (loaded.value === "invalid") return HttpServerResponse.empty({ status: 503 });

  return HttpServerResponse.uint8Array(loaded.value.bytes, {
    status: 200,
    headers: {
      "content-type": loaded.value.contentType,
      "content-length": String(loaded.value.bytes.byteLength),
      "cache-control": "private, no-store",
    },
  });
});

export const storeDonorPhoto = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const hash = pathname.slice(storeDonorPhotoPath.length);

  if (!Schema.is(photoHash)(hash)) return HttpServerResponse.empty({ status: 400 });

  return yield* writeVerifiedPhoto("donor-photos/" + hash, hash, bucket);
});

export const readDonorPhoto = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const hash = pathname.slice(storeDonorPhotoPath.length);

  if (!Schema.is(photoHash)(hash)) return HttpServerResponse.empty({ status: 400 });

  return yield* readStoredPhotoKey("donor-photos/" + hash, bucket);
});

export const storeMirroredPhoto = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const parsed = parseMirroredPhotoSegments(pathname.slice(storeMirroredPhotoPath.length));

  if (parsed === null) return HttpServerResponse.empty({ status: 400 });

  return yield* writeVerifiedPhoto(
    `mirrored-photos/${parsed.month}/${parsed.hash}`,
    parsed.hash,
    bucket,
  );
});

export const readMirroredPhoto = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const parsed = parseMirroredPhotoSegments(pathname.slice(storeMirroredPhotoPath.length));

  if (parsed === null) return HttpServerResponse.empty({ status: 400 });

  return yield* readStoredPhotoKey(`mirrored-photos/${parsed.month}/${parsed.hash}`, bucket);
});

export const storeDonorPhotoReference = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const refHash = pathname.slice(storeDonorPhotoReferencePath.length);

  if (!Schema.is(photoHash)(refHash)) return HttpServerResponse.empty({ status: 400 });

  const request = yield* HttpServerRequest.HttpServerRequest;

  const text = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1024)),
    Effect.option,
  );

  if (Option.isNone(text)) return HttpServerResponse.empty({ status: 400 });

  const photoSha = text.value.trim();

  if (!Schema.is(photoHash)(photoSha)) return HttpServerResponse.empty({ status: 400 });

  const stored = yield* bucket
    .put("donor-photo-references/" + refHash, new TextEncoder().encode(photoSha), {
      httpMetadata: { contentType: "text/plain" },
    })
    .pipe(Effect.provide(RuntimeContext.phantom), Effect.option);

  if (Option.isNone(stored)) return HttpServerResponse.empty({ status: 503 });

  return HttpServerResponse.empty({
    status: 204,
    headers: { "cache-control": "private, no-store" },
  });
});

export const readDonorPhotoReference = Effect.fnUntraced(function* (
  pathname: string,
  bucket: DonorPhotoWriter,
) {
  const refHash = pathname.slice(storeDonorPhotoReferencePath.length);

  if (!Schema.is(photoHash)(refHash)) return HttpServerResponse.empty({ status: 400 });

  const read = bucket.get;

  if (!read) return HttpServerResponse.empty({ status: 503 });

  const text = yield* retrySiteAssetRead(
    Effect.gen(function* () {
      const object = yield* read("donor-photo-references/" + refHash).pipe(
        Effect.provide(RuntimeContext.phantom),
      );

      if (object === null) return null;

      return yield* object.text().pipe(Effect.provide(RuntimeContext.phantom));
    }),
  ).pipe(Effect.option);

  if (Option.isNone(text)) return HttpServerResponse.empty({ status: 503 });

  if (text.value === null)
    return HttpServerResponse.empty({
      status: 404,
      headers: { "cache-control": "private, no-store" },
    });

  const photoSha = text.value.trim();

  if (!Schema.is(photoHash)(photoSha)) return HttpServerResponse.empty({ status: 503 });

  return HttpServerResponse.text(photoSha, {
    status: 200,
    headers: {
      "content-type": "text/plain",
      "cache-control": "private, no-store",
    },
  });
});
