import { Effect, Schema } from "effect";
import { documentPath, type ArchiveAuthority } from "./access.ts";
import { NativeResponse, validAttempt, type NativeAttempt } from "./contract.ts";
import { archiveNativeBytes, sha256, type NativeArchive } from "./body.ts";
import { archivePolicy } from "./policy.ts";
import { nativeAuthority } from "./authority.ts";

type Body = { kind: "document"; bytes: Uint8Array } | { kind: "rejected"; status: number };

export function writeNativeAttempt<E, F>(
  attempt: NativeAttempt,
  response: NativeResponse,
  read: (limit: number) => Effect.Effect<Body>,
  authority: ArchiveAuthority<E>,
  archive: NativeArchive<F>,
) {
  return Effect.gen(function* () {
    if (!validAttempt(attempt) || !Schema.is(NativeResponse)(response)) return 400;
    const policy = archivePolicy(attempt);

    if (!policy || response.status !== 200 || !policy.media.includes(response.contentType))
      return 415;

    if (!(yield* authority.pending(attempt))) return 409;
    const body = yield* read(policy.limit);

    if (body.kind === "rejected") return body.status;
    const bytes = body.bytes;

    if (!bytes.byteLength || sha256(bytes) !== response.sha256) return 400;

    if (bytes.byteLength > policy.limit) return 413;

    if (
      policy.retain &&
      !(yield* archiveNativeBytes(
        archive,
        documentPath(attempt, response.sha256),
        bytes,
        response.sha256,
      ))
    )
      return 409;

    return (yield* authority.accept(attempt, { ...response, bytes: bytes.byteLength })) ? 204 : 409;
  });
}

// In-process Cloudflare origin capture reuses the same authority and immutable
// write. No Vercel credential belongs on this path.
export function storeNativeDocument<E>(
  attempt: NativeAttempt,
  response: NativeResponse,
  bytes: Uint8Array,
  archive: NativeArchive<E>,
) {
  if (attempt.stack !== "cloudflare") return Effect.succeed(409);

  return Effect.flatMap(nativeAuthority, (authority) =>
    writeNativeAttempt(
      attempt,
      response,
      (limit) =>
        Effect.succeed(
          bytes.byteLength > limit
            ? { kind: "rejected", status: 413 }
            : { kind: "document", bytes },
        ),
      authority,
      archive,
    ),
  );
}
