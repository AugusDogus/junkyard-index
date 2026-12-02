import { Effect } from "effect";
import type { NativeArchive } from "./body.ts";
import type { NativeAttempt, NativeIdentity } from "./contract.ts";
import { privateObservations, readObservedAttempt } from "./observation.ts";
import { readNativeAttempt } from "./reader.ts";

type NativeReference =
  | { kind: "admitted"; attempt: NativeAttempt }
  | { kind: "observed"; identity: NativeIdentity };

/** Read the physical attempt pinned by the source's winning checkpoint. */
export function readNativeArchive<E>(
  ref: NativeReference,
  bucket: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    if (ref.kind === "admitted") return yield* readNativeAttempt(ref.attempt, bucket);

    return yield* readObservedAttempt(ref.identity, yield* privateObservations, bucket);
  });
}
