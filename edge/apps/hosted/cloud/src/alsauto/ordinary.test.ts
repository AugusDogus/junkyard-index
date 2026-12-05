import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { readAlsautoPublication } from "./ordinary.ts";
import { alsautoRunId } from "./publication.ts";

const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

const evidence = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
  gunzipSync(
    readFileSync(
      new URL(
        "../../../../../../src/server/ingestion/alsauto-test-fixtures/evidence.json.gz",
        import.meta.url,
      ),
    ),
  ).toString(),
);

const state = {
  source: "alsauto",
  version: 1,
  scope: "baa1ab4b24a5e87c9b5b63690bff92599a48076fffae8da5470105e4f3281eb1",
  phase: "complete",
  previousAcceptedCount: null,
  evidence,
};

const raw = JSON.stringify({ ...state, checksum: sha(JSON.stringify(state)) });

const source = "alsauto",
  day = "2026-11-17",
  legacyRunId = "00000000-0000-4000-8000-000000000001";

const sourceRun = "00000000-0000-4000-8000-000000000002:alsauto";
const startedAt = Date.parse(day + "T07:00:00Z");
const runId = alsautoRunId(legacyRunId + ":alsauto");
const predecessor = { sourceRun, publishedAt: startedAt - 86400000, accepted: 693 };

const release = {
  source,
  day,
  runId,
  legacyRunId,
  archiveDigest: sha(raw),
  previousAcceptedCount: null,
  startedAt,
  predecessor,
  ordinaryClock: { commitStartedAt: startedAt + 1000, publishedAt: startedAt + 2000 },
  controls: 62,
  processed: 703,
  accepted: 693,
  rejected: 10,
  duplicates: 0,
} as const;

function replay(priorRun: string, recordedAccepted: number) {
  const body = JSON.stringify({ ...release, accepted: recordedAccepted });

  const pointer = {
    source,
    day,
    legacyRunId,
    candidateRunId: runId,
    manifestSha256: sha(body),
  } as const;

  const directory = "archive/alsauto/" + day + "/" + legacyRunId + "/";

  const files = new Map([
    [directory + "manifest/" + sha(body), body],
    [directory + "cursor/" + sha(raw), raw],
  ]);

  return Effect.runPromise(
    readAlsautoPublication(
      pointer,
      {
        kind: "first",
        accepted: predecessor.accepted,
        publishedAt: predecessor.publishedAt,
        runId: priorRun,
      },
      (key, limit) => {
        const file = files.get(key);

        if (file === undefined || Buffer.byteLength(file) > limit)
          return Effect.fail(new Error("Unexpected archive read"));

        return Effect.succeed(Buffer.from(file));
      },
    ),
  );
}

test("checks the actual predecessor and ordinary counts before staging Franklin", async () => {
  await expect(replay("wrong-but-same-count", 693)).rejects.toThrow("predecessor");
  await expect(replay(sourceRun, 694)).rejects.toThrow("accounting");
  const { manifest, parts } = await replay(sourceRun, 693);
  expect(parts.map((p) => p.vehicles.length)).toEqual([500, 193]);
  expect(manifest.explicitlyObservedVins?.length).toBe(1);
  expect(manifest.priorPublication).toEqual({
    sourceRun,
    candidateRun: alsautoRunId(sourceRun),
    publishedAt: predecessor.publishedAt,
  });
  expect(manifest.expected).toEqual({
    raw: 703,
    processed: 703,
    unique: 693,
    rejected: 10,
    reportedDuplicates: 0,
  });
});
