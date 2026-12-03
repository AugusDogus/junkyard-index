import { Effect, type Schema } from "effect";
import {
  ordinarySha256,
  ordinaryArchivePrefix,
  ordinaryDocumentPath,
} from "../ordinary-document.ts";
import { replayTritownArchive } from "./archive.ts";
import { TritownError } from "./census.ts";
import { directory, pageBody, vin } from "./fixture.test-support.ts";
import { tritownPagePath } from "./target.ts";
import { TRITOWN_ORIGIN } from "./yard.ts";

const encoder = new TextEncoder();
const hash = (value: Schema.Json) => ordinarySha256(JSON.stringify(value));

export function tritownArchiveFixture() {
  const source = "tritown";
  const legacyRunId = "00000000-0000-4000-8000-000000000001";
  const candidateRunId = "00000000-0000-4000-8000-000000000002";
  const day = "2026-12-03";
  const startedAt = Date.parse(day + "T07:00:00Z");
  const objects = new Map<string, Uint8Array>();
  const release = { day, legacyRunId, candidateRunId, manifestSha256: "" };
  const documents: { url: string; bytes: number; sha256: string }[] = [];

  function retain(url: string, raw: string) {
    const bytes = encoder.encode(raw);
    const doc = { url, bytes: bytes.length, sha256: ordinarySha256(bytes) };
    documents.push(doc);
    objects.set(ordinaryArchivePrefix(source, release) + ordinaryDocumentPath(doc), bytes);
  }

  const initialCursorSha256 = hash({ phase: "start" });
  const terminalCursorSha256 = hash({ phase: "complete" });
  const nonce = "9999999999";
  retain(TRITOWN_ORIGIN + "/cars/", directory(nonce));

  for (let page = 1; page <= 32; page++)
    retain(TRITOWN_ORIGIN + tritownPagePath(page, nonce), pageBody(page, 32));
  const active = Array.from({ length: 159 }, (_, i) => vin(i + 2));

  const snapshotSha256 = hash([
    active.map((id) => JSON.stringify([id, "mount-joy"])).sort(),
    [vin(1)],
  ]);

  const manifest = {
    source,
    day,
    legacyRunId,
    sourceRunId: legacyRunId + ":tritown",
    candidateRunId,
    startedAt,
    completedAt: startedAt + 1000,
    ordinaryClock: { commitStartedAt: startedAt + 2000, publishedAt: startedAt + 3000 },
    previous: {
      runId: "00000000-0000-4000-8000-000000000003",
      publishedAt: startedAt - 10000,
      accepted: 160,
    },
    accepted: 159,
    recordsProcessed: 160,
    recordsRejected: 1,
    duplicateVehicles: 0,
    activeVinSha256: hash(active.sort()),
    initialCursorSha256,
    terminalCursorSha256,
    pages: 32,
    checkpoints: [
      {
        pagesBefore: 0,
        pagesAfter: 32,
        beforeSha256: initialCursorSha256,
        afterSha256: terminalCursorSha256,
        snapshotSha256,
      },
    ],
    documents,
  };

  function inputs(): Parameters<typeof replayTritownArchive> {
    const raw = encoder.encode(JSON.stringify(manifest));

    return [
      { ...release, manifestSha256: ordinarySha256(raw) },
      raw,
      (key) => {
        const bytes = objects.get(key);

        return bytes
          ? Effect.succeed(bytes)
          : Effect.fail(new TritownError({ operation: "read", message: "missing original" }));
      },
    ];
  }

  return { manifest, objects, inputs, replay: () => replayTritownArchive(...inputs()) };
}
