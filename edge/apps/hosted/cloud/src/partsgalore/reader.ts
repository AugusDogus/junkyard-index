import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import type { NativeArchive } from "../native-archive/body.ts";
import { readNativeAttempt } from "../native-archive/reader.ts";
import {
  partsGaloreAttempt,
  partsGaloreEnrollment,
  type PartsGaloreDemand,
  type PartsGaloreEnrollment,
} from "./day.ts";

export function readPartsGalore<E>(
  enrollment: PartsGaloreEnrollment,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return readNativeAttempt(partsGaloreAttempt(enrollment), archive).pipe(
    Effect.map((record) => (record.kind === "document" ? record : null)),
    Effect.catchTag("NativeArchiveUnavailable", () => Effect.succeed(null)),
  );
}

export function recoverPartsGalore<E>(
  demand: typeof PartsGaloreDemand.Type,
  archive: Pick<NativeArchive<E>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const row = yield* partsGaloreEnrollment(demand.day);
    const record = row?.runId === demand.runId ? yield* readPartsGalore(row, archive) : null;
    const headers = { "cache-control": "private, no-store, no-transform" };

    if (!record) return HttpServerResponse.empty({ status: 409, headers });

    return HttpServerResponse.uint8Array(record.bytes, {
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-partsgalore-attempt": record.attemptId,
        "x-partsgalore-run": record.runId,
        "x-partsgalore-day": record.day,
        "x-partsgalore-sha256": record.sha256,
        "x-partsgalore-admitted-at": record.admittedAt,
        "x-partsgalore-finished-at": record.finishedAt,
      },
    });
  });
}
