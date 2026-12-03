import { Effect, Schema } from "effect";
import { documentPath, type ArchiveAuthority } from "./access.ts";
import { sha256, type NativeArchive } from "./body.ts";
import { provenance, validAttempt, type NativeAttempt } from "./contract.ts";
import { nativeAuthority } from "./authority.ts";
import { archivePolicy } from "./policy.ts";

export class NativeArchiveUnavailable extends Schema.TaggedError<NativeArchiveUnavailable>()(
  "NativeArchiveUnavailable",
  { message: Schema.String },
) {}

export function readVerifiedNativeAttempt<E, F>(
  attempt: NativeAttempt,
  authority: ArchiveAuthority<E>,
  archive: Pick<NativeArchive<F>, "readIfSize">,
) {
  return Effect.gen(function* () {
    if (!validAttempt(attempt))
      return yield* new NativeArchiveUnavailable({ message: "Invalid source attempt identity." });
    const policy = archivePolicy(attempt, "replay");

    if (!policy)
      return yield* new NativeArchiveUnavailable({
        message: "The attempted request has no native archive policy.",
      });
    const finished = yield* authority.finished(attempt);

    if (!finished)
      return yield* new NativeArchiveUnavailable({
        message: "No matching finished source response. Preserve the prior checkpoint.",
      });

    const times = {
      ...provenance(attempt),
      admittedAt: finished.admittedAt,
      finishedAt: finished.finishedAt,
    };

    if (policy.optional404 && finished.status === 404 && finished.document === null)
      return {
        kind: "negative" as const,
        status: 404 as const,
        retainedBytes: 0 as const,
        retainedSha256: sha256(""),
        ...times,
      };
    const receipt = finished.document;

    if (
      !receipt ||
      finished.status !== 200 ||
      receipt.status !== finished.status ||
      !policy.media.includes(receipt.contentType) ||
      !Number.isSafeInteger(receipt.bytes) ||
      receipt.bytes <= 0 ||
      receipt.bytes > policy.limit
    )
      return yield* new NativeArchiveUnavailable({
        message: "The completed response does not match an admitted native document.",
      });

    if (!policy.retain) return { kind: "observation" as const, ...receipt, ...times };
    const bytes = yield* archive.readIfSize(documentPath(attempt, receipt.sha256), receipt.bytes);

    if (!bytes || bytes.byteLength !== receipt.bytes || sha256(bytes) !== receipt.sha256)
      return yield* new NativeArchiveUnavailable({
        message:
          "The archived response differs from its immutable receipt. Restore the original object.",
      });

    return {
      kind: "document" as const,
      status: receipt.status,
      contentType: receipt.contentType,
      sha256: receipt.sha256,
      bytes,
      ...times,
    };
  });
}

export const readNativeAttempt = <E>(
  attempt: NativeAttempt,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) =>
  Effect.flatMap(nativeAuthority, (authority) =>
    readVerifiedNativeAttempt(attempt, authority, archive),
  );
