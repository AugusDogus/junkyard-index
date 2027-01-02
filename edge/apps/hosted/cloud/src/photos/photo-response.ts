import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import type { ReadBucketClient } from "alchemy/Cloudflare/R2";
import { Effect, Option, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { retrySiteAssetRead } from "../infrastructure/site-asset.ts";
import {
  mirroredPhotoPrefix,
  parseMirroredPhotoSegments,
  photoHash,
  photoPrefix,
  photoSize,
  photoType,
} from "./donor-photo.ts";

const missing = () =>
  HttpServerResponse.empty({
    status: 404,
    headers: { "cache-control": "public, max-age=0, must-revalidate" },
  });

const unavailable = () =>
  HttpServerResponse.empty({
    status: 503,
    headers: { "cache-control": "no-store", "retry-after": "60" },
  });

// A multipart range is served as the entire representation by the current CDN.
function rangeOf(value: string | undefined, size: number) {
  if (value === undefined || value.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value.trim());

  if (!match || (!match[1] && !match[2])) return "invalid";
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;

  return start <= end ? { start, end } : "invalid";
}

export interface DonorPhotoReader {
  readonly get: (key: string) => Effect.Effect<
    {
      readonly size: number;
      readonly httpMetadata?: { readonly contentType?: string };
      readonly bytes: () => Effect.Effect<Uint8Array, unknown, RuntimeContext>;
    } | null,
    unknown,
    RuntimeContext
  >;
}

export const preservedPhotoResponse = Effect.fnUntraced(
  function* (pathname: string, bucket: DonorPhotoReader | ReadBucketClient) {
    const request = yield* HttpServerRequest.HttpServerRequest;

    if (request.method !== "GET" && request.method !== "HEAD")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });

    let r2Key: string;
    let hash: string;

    if (pathname.startsWith(mirroredPhotoPrefix)) {
      const decoded = Option.liftThrowable(decodeURIComponent)(
        pathname.slice(mirroredPhotoPrefix.length),
      );

      const parsed = Option.isSome(decoded) ? parseMirroredPhotoSegments(decoded.value) : null;

      if (parsed === null) return missing();
      r2Key = `mirrored-photos/${parsed.month}/${parsed.hash}`;
      hash = parsed.hash;
    } else {
      const decoded = Option.liftThrowable(decodeURIComponent)(pathname.slice(photoPrefix.length));
      const candidate = Option.getOrNull(decoded);

      if (!Schema.is(photoHash)(candidate)) return missing();
      r2Key = "donor-photos/" + candidate;
      hash = candidate;
    }

    const loaded = yield* retrySiteAssetRead(
      Effect.gen(function* () {
        const object = yield* bucket.get(r2Key).pipe(Effect.provide(RuntimeContext.phantom));

        if (!object) return null;

        const type = object.httpMetadata?.contentType;

        if (!Schema.is(photoSize)(object.size) || !Schema.is(photoType)(type))
          return "invalid" as const;

        const bytes = yield* object.bytes().pipe(Effect.provide(RuntimeContext.phantom));

        return { size: object.size, type, bytes };
      }),
    );

    if (loaded === null) return missing();

    if (loaded === "invalid") return unavailable();

    const { size, type, bytes } = loaded;

    if (bytes.byteLength !== size || createHash("sha256").update(bytes).digest("hex") !== hash)
      return unavailable();

    const signature = type === "image/jpeg" ? "ffd8ff" : "89504e470d0a1a0a";

    if (!Buffer.from(bytes.subarray(0, signature.length / 2)).equals(Buffer.from(signature, "hex")))
      return unavailable();

    const etag = '"' + hash + '"';
    const immutable = { etag, "cache-control": "public, max-age=31536000, immutable" };
    const matches = request.headers["if-match"]?.split(",").map((tag) => tag.trim());

    if (matches && !matches.includes("*") && !matches.includes(etag))
      return HttpServerResponse.text("Precondition Failed", {
        status: 412,
        headers: { "cache-control": "public, max-age=0, must-revalidate" },
      });

    const tags = (request.headers["if-none-match"] ?? "").split(",").map((tag) => tag.trim());

    if (tags.some((tag) => tag === "*" || tag === etag || tag === "W/" + etag))
      return HttpServerResponse.empty({ status: 304, headers: immutable });

    const ifRange = request.headers["if-range"];

    const range = rangeOf(!ifRange || ifRange === etag ? request.headers.range : undefined, size);

    if (range === "invalid")
      return HttpServerResponse.text("Range Not Satisfiable", {
        status: 416,
        headers: {
          ...immutable,
          "content-range": "bytes */" + size,
          "x-content-type-options": "nosniff",
        },
      });

    const body = range ? bytes.subarray(range.start, range.end + 1) : bytes;

    const headers = {
      ...immutable,
      "content-type": type,
      "x-content-type-options": "nosniff",
      "content-length": String(body.byteLength),
    };

    const options = {
      status: range ? 206 : 200,
      headers: range
        ? { ...headers, "content-range": `bytes ${range.start}-${range.end}/${size}` }
        : headers,
    };

    return request.method === "HEAD"
      ? HttpServerResponse.empty(options)
      : HttpServerResponse.uint8Array(body, options);
  },
  Effect.catch(() => Effect.succeed(unavailable())),
);
