import { expect, test } from "bun:test";
import { sandwFixture as saved } from "./fixture.test-support.ts";
import { Effect, Result } from "effect";
import {
  ordinaryArchivePrefix,
  ordinaryDocumentPath,
  ordinarySha256,
} from "../ordinary-document.ts";
import { replaySandwArchive } from "./archive.ts";
import { SANDW_CENSUS_REQUESTS } from "./yard.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

const payload = [
  saved.owner,
  saved.scope,
  saved.opening,
  "\uFEFF" + saved.closing,
  saved.owner + "\n",
].map(bytes);

const release = {
  day: "2026-11-02",
  candidateRunId: "05022ecd-005a-45ac-9860-84d27f940633",
  legacyRunId: "4aca7372-71f4-45a4-be84-ee2b776c5072",
  manifestSha256: "",
};

const start = Date.parse(release.day + "T14:00:00Z");

const documents = payload.map((body, i) => ({
  url: SANDW_CENSUS_REQUESTS[i] ?? "",
  yard: "lithonia-upull",
  method: "GET",
  status: 200,
  bytes: body.length,
  sha256: ordinarySha256(body),
}));

const manifest = {
  source: "sandw",
  version: 1,
  day: release.day,
  legacyRunId: release.legacyRunId,
  candidateRunId: release.candidateRunId,
  sourceRunId: release.legacyRunId + ":sandw",
  previous: {
    runId: "37af31d0-d923-4824-9667-43ac040c6765",
    publishedAt: start - 86400000,
    accepted: 624,
  },
  startedAt: start,
  completedAt: start + 5000,
  ordinaryClock: { commitStartedAt: start + 6000, publishedAt: start + 7000 },
  documents,
  accepted: 624,
  processed: 624,
  rejected: 0,
  duplicates: 0,
  winningSnapshotSha256: "4678bc38a53bdf220f3a3bcee0497c1223c5148329b8ad8bcf0d8a366cbe9eec",
};

function run(m = manifest, bodies = payload) {
  const raw = bytes(JSON.stringify(m));
  const pin = { ...release, manifestSha256: ordinarySha256(raw) };
  const keys: string[] = [];

  return {
    keys,
    result: Effect.runPromise(
      Effect.result(
        replaySandwArchive(pin, raw, (key, size) =>
          Effect.sync(() => {
            const i = keys.length;
            keys.push(key);

            const doc = documents[i],
              body = bodies[i];

            if (!doc || !body) throw new Error("Unexpected extra archive read");
            expect(key).toBe(ordinaryArchivePrefix("sandw", pin) + ordinaryDocumentPath(doc));
            expect(size).toBe(doc.bytes);

            return body;
          }),
        ),
      ),
    ),
  };
}

test("verifies five individual byte receipts and the independent ordinary snapshot", async () => {
  const call = run(),
    result = await call.result;

  expect(Result.isSuccess(result)).toBe(true);
  expect(new Set(call.keys).size).toBe(5);
});

test("rejects replaced closing bytes, wrong accepted fields and reordered responses", async () => {
  const bad = run(manifest, payload.with(3, bytes(saved.closing)));
  expect(Result.isFailure(await bad.result)).toBe(true);
  expect(bad.keys.length).toBe(4);
  const wrong = run({ ...manifest, winningSnapshotSha256: ordinarySha256("changed color") });
  expect(Result.isFailure(await wrong.result)).toBe(true);
  expect(wrong.keys.length).toBe(5);

  for (const m of [
    { ...manifest, documents: documents.toReversed() },
    { ...manifest, previous: { ...manifest.previous, publishedAt: start } },
    { ...manifest, legacyRunId: release.candidateRunId },
  ]) {
    const item = run(m);
    expect(Result.isFailure(await item.result)).toBe(true);
    expect(item.keys).toHaveLength(0);
  }
});
