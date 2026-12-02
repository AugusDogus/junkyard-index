import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { prepareTulsaDocuments, TulsaControlUrls } from "./transcript.ts";

const bytes = new TextEncoder().encode("native response");

const run = {
  day: "2026-11-15",
  workerStart: Date.parse("2026-11-15T12:00:00Z"),
  ordinaryRun: crypto.randomUUID(),
  receipts: TulsaControlUrls.map((url, ordinal) => ({
    url,
    ordinal,
    attempt: crypto.randomUUID(),
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  })),
};

test("verifies all six raw attempts, including each separately admitted closing URL", async () => {
  const requests: number[] = [];

  const result = await Effect.runPromise(
    prepareTulsaDocuments(run, (row) =>
      Effect.sync(() => {
        requests.push(row.ordinal);

        return bytes;
      }),
    ),
  );

  expect(requests).toEqual([0, 1, 2, 3, 4, 5]);
  expect(await Effect.runPromise(result.documents.read(5, TulsaControlUrls[5]))).toBe(
    "native response",
  );
  expect(
    await Effect.runPromise(result.documents.read(4, TulsaControlUrls[5]).pipe(Effect.flip)),
  ).toMatchObject({ ordinal: 4 });
});

test("rejects incomplete, reordered or reused attempts before reading bodies", async () => {
  for (const changed of [
    { ...run, day: "2026-11-16" },
    { ...run, receipts: run.receipts.slice(0, -1) },
    { ...run, receipts: run.receipts.toReversed() },
    { ...run, receipts: run.receipts.map((r) => ({ ...r, attempt: run.ordinaryRun })) },
    { ...run, receipts: run.receipts.map((r) => ({ ...r, url: TulsaControlUrls[1] })) },
  ]) {
    let reads = 0;

    const result = await Effect.runPromise(
      prepareTulsaDocuments(changed, () =>
        Effect.sync(() => {
          reads++;

          return bytes;
        }),
      ).pipe(Effect.result),
    );

    expect(result._tag).toBe("Failure");
    expect(reads).toBe(0);
  }
});

test("rejects body size, SHA-256 or UTF-8 mismatches before releasing any document", async () => {
  for (const body of [bytes.slice(0, -1), new Uint8Array(bytes.length)]) {
    expect(
      await Effect.runPromise(
        prepareTulsaDocuments(run, () => Effect.succeed(body)).pipe(Effect.flip),
      ),
    ).toMatchObject({ ordinal: 0 });
  }

  const raw = Uint8Array.of(0xff);

  const receipts = run.receipts.map((r) => ({
    ...r,
    bytes: raw.length,
    sha256: createHash("sha256").update(raw).digest("hex"),
  }));

  expect(
    await Effect.runPromise(
      prepareTulsaDocuments({ ...run, receipts }, () => Effect.succeed(raw)).pipe(Effect.flip),
    ),
  ).toMatchObject({ ordinal: 0 });
});
