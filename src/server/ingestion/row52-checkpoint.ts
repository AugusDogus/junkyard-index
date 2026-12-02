import { createHash } from "node:crypto";
import { put } from "@vercel/blob";
import type { Row52DurableCursor } from "./durable-source";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import type { Row52Capture, Row52Run } from "./row52-capture";

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const position = (cursor: Row52DurableCursor) => ({
  afterLocationId: cursor.afterLocationId,
  locationIds: cursor.locationIds,
  skip: cursor.skip,
});

export async function retainRow52Checkpoint(
  run: Row52Run,
  before: Row52DurableCursor,
  fetched: FetchedDurableSourceChunk<"row52">,
  excluded: ReadonlySet<number>,
  capture: Row52Capture,
  token: string,
) {
  const documents = capture.checkpoint();
  const previous = before.nativeReceipt;
  if (
    !documents ||
    fetched.status === "failed" ||
    (!previous &&
      (before.afterLocationId !== 0 ||
        before.locationIds.length !== 0 ||
        before.skip !== 0))
  ) {
    console.error(
      "Row52 native evidence is incomplete for run %s. Exclude this run from candidate publication.",
      run.runId,
    );
    return fetched;
  }
  const ordinal = previous ? previous.ordinal + 1 : 0;
  const body = JSON.stringify({
    version: 1,
    source: "row52",
    ...run,
    ordinal,
    previous: previous?.sha256 ?? null,
    before: position(before),
    after: position(fetched.cursor),
    status: fetched.status,
    excludedLocationIds: [...excluded].sort((a, b) => a - b),
    documents,
    snapshotSha256: digest(JSON.stringify(fetched.vehicles)),
    processed: fetched.vehiclesProcessed,
    unique: fetched.uniqueVehicles,
    rejected: fetched.rejectedVehicles,
    duplicates: fetched.duplicateVehicles,
    yards: (fetched.yards ?? []).map((y) => y.code),
    pages: fetched.pagesProcessed,
  });
  const sha256 = digest(body);
  try {
    await put(
      "row52-native/v1/" + run.day + "/" + run.runId + "/" + sha256 + ".json",
      body,
      {
        access: "private",
        token,
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/json",
      },
    );
    return {
      ...fetched,
      cursor: { ...fetched.cursor, nativeReceipt: { ordinal, sha256 } },
    };
  } catch {
    console.error(
      "Could not retain Row52 checkpoint %d for run %s. Its ordinary inventory can proceed. Exclude the candidate day.",
      ordinal,
      run.runId,
    );
    return fetched;
  }
}
