import { expect, test } from "bun:test";
import { Effect } from "effect";
import { ordinarySha256 } from "../ordinary-document.ts";
import { replayLittletonArchive } from "./archive.ts";
import { LITTLETON_ORIGIN } from "./yard.ts";

const startedAt = Date.UTC(2026, 10, 12);

const predecessor = {
  runId: "482a54b5-7868-4fc7-93d3-494dbf0a51ef",
  publishedAt: startedAt - 1,
  accepted: 1079,
};

const runId = "29bebfc6-71d8-452b-ba87-1f547ab22cdb";
const candidateRunId = "ed195962-694e-4972-b17e-2bf14d85b46c";
const data = new TextEncoder().encode("owner");

const body = {
  url: LITTLETON_ORIGIN + "/",
  yard: "littleton",
  method: "GET",
  requestSha256: ordinarySha256(""),
  status: 200,
  sentAt: startedAt,
  receivedAt: startedAt,
  finishedAt: startedAt,
  bytes: data.length,
  sha256: ordinarySha256(data),
};

const checkpoint = {
  stepId: "fixture-step",
  attempt: 1,
  pagesBefore: 0,
  pagesAfter: 1,
  beforeSha256: ordinarySha256('{"phase":"start"}'),
  afterSha256: ordinarySha256('{"phase":"complete"}'),
  snapshotSha256: ordinarySha256("membership"),
  documents: Array.from({ length: 9 }, () => body),
};

const manifest = {
  workflowId: "wrun_Fixture",
  deploymentId: "dpl_Fixture",
  source: "littleton",
  day: "2026-11-12",
  legacyRunId: runId,
  sourceRunId: runId + ":littleton",
  candidateRunId,
  startedAt,
  completedAt: startedAt,
  previous: predecessor,
  ordinaryClock: { commitStartedAt: startedAt, publishedAt: startedAt },
  pages: 1,
  accepted: 1079,
  recordsProcessed: 1079,
  recordsRejected: 0,
  recordsExcluded: 0,
  duplicateVehicles: 0,
  vehiclesSha256: ordinarySha256("rows"),
  checkpoints: [checkpoint],
};

function replay(
  input: typeof manifest,
  read: (key: string, bytes: number) => Effect.Effect<Uint8Array>,
) {
  const raw = new TextEncoder().encode(JSON.stringify(input));

  const release = {
    workflowId: manifest.workflowId,
    deploymentId: manifest.deploymentId,
    day: manifest.day,
    legacyRunId: runId,
    candidateRunId,
    manifestSha256: ordinarySha256(raw),
  };

  return Effect.runPromise(replayLittletonArchive(release, raw, read));
}

test("rejects a checkpoint fork or overlapping physical clocks before reading a body", async () => {
  const unread = () => {
    throw new Error("unexpected body read");
  };

  await expect(
    replay(
      { ...manifest, checkpoints: [{ ...checkpoint, beforeSha256: checkpoint.afterSha256 }] },
      unread,
    ),
  ).rejects.toThrow("checkpoint chain");
  const documents = [{ ...body, finishedAt: startedAt + 1 }, ...checkpoint.documents.slice(1)];
  await expect(
    replay({ ...manifest, checkpoints: [{ ...checkpoint, documents }] }, unread),
  ).rejects.toThrow("checkpoint chain");
});

test("reads only the run-scoped content address and verifies original bytes before parsing", async () => {
  let calls = 0;
  await expect(
    replay(manifest, (key, size) => {
      calls++;
      expect(key).toBe(
        `archive/littleton/${manifest.day}/${runId}/document/${ordinarySha256(body.url)}/${body.sha256}`,
      );
      expect(size).toBe(data.length);

      return Effect.succeed(new Uint8Array(size));
    }),
  ).rejects.toThrow("SHA-256");
  expect(calls).toBe(1);
});
