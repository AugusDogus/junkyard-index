import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

const maxBytes = 5 * 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

class PhotoUnavailable extends Schema.TaggedError<PhotoUnavailable>()("PhotoUnavailable", {
  cause: Schema.Defect(),
}) {}

const missing = () =>
  HttpServerResponse.empty({ status: 404, headers: { "cache-control": "public, max-age=3600" } });

async function readPhoto(answer: Response) {
  // workerd supports manual redirects. Refuse the same five statuses as fetch's error mode.
  if (redirectStatuses.has(answer.status)) {
    await answer.body?.cancel();

    return "redirect";
  }

  const mime = answer.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();

  if (
    !answer.ok ||
    mime !== "image/jpeg" ||
    Number(answer.headers.get("content-length")) > maxBytes
  ) {
    await answer.body?.cancel();

    return null;
  }

  const reader = answer.body?.getReader();
  let buffer = new Uint8Array(0);
  let length = 0;

  if (!reader) return buffer;

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;
      const size = length + chunk.value.byteLength;

      if (size > maxBytes) {
        await reader.cancel();

        return null;
      }

      if (size > buffer.length) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(size, buffer.length * 2)));

        next.set(buffer.subarray(0, length));
        buffer = next;
      }

      buffer.set(chunk.value, length);
      length = size;
    }
  } finally {
    reader.releaseLock();
  }

  return buffer.subarray(0, length);
}

type FetchPhoto = (url: URL, init: RequestInit) => Promise<Response>;

export const serveYardPhoto = Effect.fnUntraced(function* (
  path: string,
  method: "GET" | "HEAD",
  fetchPhoto: FetchPhoto = fetch,
) {
  const upstream = YardPhotoRelay.upstreamUrl(path);

  if (!upstream) return missing();

  return yield* Effect.tryPromise({
    try: async (signal) =>
      readPhoto(
        await fetchPhoto(upstream, {
          method: "GET",
          headers: { "user-agent": "JunkyardIndex/1.0", accept: "image/*" },
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        }),
      ),
    catch: (cause) => new PhotoUnavailable({ cause }),
  }).pipe(
    Effect.flatMap((photo) => {
      if (photo === "redirect") return new PhotoUnavailable({ cause: "CDN returned a redirect" });

      if (photo === null) return Effect.succeed(missing());

      const headers = {
        "content-type": "image/jpeg",
        "content-length": String(photo.byteLength),
        "cache-control": "public, max-age=86400, s-maxage=2592000",
        "x-content-type-options": "nosniff",
      };

      return Effect.succeed(
        method === "HEAD"
          ? HttpServerResponse.empty({ status: 200, headers })
          : HttpServerResponse.uint8Array(photo, { headers }),
      );
    }),
    Effect.catch((error) =>
      Effect.logWarning("Yard photo relay could not read the CDN", {
        url: upstream.href,
        cause: error.cause,
      }).pipe(
        Effect.as(
          HttpServerResponse.empty({ status: 502, headers: { "cache-control": "no-store" } }),
        ),
      ),
    ),
  );
});
