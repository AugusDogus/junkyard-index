import { Effect } from "effect";
import type { NativeArchive } from "../native-archive/body.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import { partsGaloreAttempt, type PartsGaloreEnrollment } from "./day.ts";

export function readPartsGalore<E>(
  enrollment: PartsGaloreEnrollment,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return readNativeAttempt(partsGaloreAttempt(enrollment), archive).pipe(
    Effect.map((record) => (record.kind === "document" ? record : null)),
    Effect.catchTag("NativeArchiveUnavailable", () => Effect.succeed(null)),
  );
}
