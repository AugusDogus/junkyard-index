import { Effect, Schema } from "effect";
import { type NativeArchive, sha256 } from "../native-archive/body.ts";
import { digest } from "../native-archive/contract.ts";
import { conflict } from "../publication/source-policy.ts";
import {
  archivedPickapartvaDocument,
  matchPickapartvaClosure,
  PickapartvaAcceptance,
  PickapartvaManifest,
} from "./closure.ts";

const strict = { onExcessProperty: "error" } as const;

export function preparePickapartvaDay<E>(
  acceptedPin: string,
  manifestPin: string,
  acceptedBytes: Uint8Array,
  manifestBytes: Uint8Array,
  archive: Pick<NativeArchive<E>, "readIfSize">,
  expected?: Pick<typeof PickapartvaAcceptance.Type, "day" | "runId">,
) {
  return Effect.gen(function* () {
    if (
      !Schema.is(digest)(acceptedPin) ||
      !Schema.is(digest)(manifestPin) ||
      acceptedBytes.length > 32_768 ||
      manifestBytes.length > 8_388_608 ||
      sha256(acceptedBytes) !== acceptedPin ||
      sha256(manifestBytes) !== manifestPin
    )
      return yield* conflict("Pick-A-Part VA archive or independent acceptance digest differs.");

    const decode = (bytes: Uint8Array) =>
      Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => conflict("Pick-A-Part VA closure contains malformed UTF-8."),
      });

    const acceptance = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(PickapartvaAcceptance),
    )(yield* decode(acceptedBytes), strict);

    if (expected && (acceptance.day !== expected.day || acceptance.runId !== expected.runId))
      return yield* conflict("Virginia acceptance belongs to a different day or run.");

    const closure = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PickapartvaManifest))(
      yield* decode(manifestBytes),
      strict,
    );

    const { parts, snapshotSha256 } = yield* matchPickapartvaClosure(closure, acceptance, (doc) =>
      archivedPickapartvaDocument(acceptance, doc, archive),
    );

    return {
      acceptance,
      closureSha256: manifestPin,
      parts,
      snapshotSha256,
      documents: closure.documents.length,
    };
  });
}
