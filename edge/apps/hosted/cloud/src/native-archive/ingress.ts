import { Effect } from "effect";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import { readNativeBody, type NativeArchive } from "./body.ts";
import { nativeUpload, type NativeSource } from "./contract.ts";
import { writeNativeAttempt } from "./store.ts";
import type { ArchiveAuthority } from "./access.ts";

const headers = { "cache-control": "private, no-store" };
const reject = (status: number) => HttpServerResponse.empty({ status, headers });

// Caller authenticates the Vercel budget credential before reaching this entry.
export function receiveNativeAttempt<E, F>(
  request: HttpServerRequest.HttpServerRequest,
  source: typeof NativeSource.Type,
  attemptId: string,
  authority: ArchiveAuthority<E>,
  archive: NativeArchive<F>,
) {
  const claim = nativeUpload(request, source, attemptId);

  if (!claim) return Effect.succeed(reject(400));

  return writeNativeAttempt(
    claim.attempt,
    claim.response,
    (limit) =>
      readNativeBody(request, limit).pipe(
        Effect.match({
          onFailure: (status) => ({ kind: "rejected" as const, status }),
          onSuccess: (bytes) => ({ kind: "document" as const, bytes }),
        }),
      ),
    authority,
    archive,
  ).pipe(
    Effect.map((status) =>
      status === 204
        ? HttpServerResponse.empty({
            status: 204,
            headers: { ...headers, etag: '"' + claim.response.sha256 + '"' },
          })
        : reject(status),
    ),
    Effect.catch(() => Effect.succeed(reject(503))),
  );
}
