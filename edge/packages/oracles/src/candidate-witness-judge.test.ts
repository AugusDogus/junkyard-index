import { expect, test } from "bun:test";
import { Effect } from "effect";
import { buyerHourFixture } from "./buyer-hour-fixture.ts";
import { buyer, now, checkpoint, workerVersion, supplement } from "./candidate-witness-fixture.ts";
import { judgeCandidateWindow } from "./candidate-witness-judge.ts";

const primary = Array.from({ length: 48 }, (_, i) => ({
  buyer: JSON.stringify(buyerHourFixture(i)),
}));

const run = (supplement: string, slotDigests?: readonly (string | null)[]) =>
  Effect.runPromise(
    judgeCandidateWindow(
      [{ buyer, supplement, slotDigests }, ...primary.slice(1)],
      [workerVersion],
    ),
  );

test("counts only globally corroborated pages at the expected stage version", async () => {
  const s = supplement();
  const body = JSON.stringify(s);

  const hashes = Array.from({ length: 16 }, (_, i) =>
    i === 0 ? (s.measured[0]?.receiptSha256 ?? null) : null,
  );

  const judged = await run(body, hashes);
  expect(judged.candidate).toMatchObject({
    matchedPages: 48,
    stableReplays: 1,
    missingCandidateEvidence: 47,
    differingExactCounts: 0,
    differingCurrentEligibility: 0,
  });
  expect(judged.corroborated).toMatchObject({ stableReplays: 1, missingCandidateEvidence: 47 });
  expect(judged.independentlyReadSlotDigests).toBe(1);
  expect(judged.gatedDays).toBe(0);
  const archived = await run(body);
  expect(archived.candidate.stableReplays).toBe(1);
  expect(archived.corroborated.stableReplays).toBe(0);
});

test("preserves page differences and refuses a changed receipt, locator or checkpoint", async () => {
  const s = supplement(true);
  expect((await run(JSON.stringify(s))).candidate).toMatchObject({
    differingOrderedPages: 1,
    differingExactCounts: 0,
  });

  const c = s.candidate.comparisons[0],
    m = s.measured[0];

  if (!c || !m) throw Error("Missing synthetic measurement.");

  for (const rejected of [
    { ...s, buyerSha256: "c".repeat(64) },
    { ...s, workerVersion: "a".repeat(36) },
    { ...s, candidate: { ...s.candidate, after: { ...checkpoint, acceptedDays: 1 } } },
    { ...s, candidate: { ...s.candidate, comparisons: [{ ...c, logRow: 1 }] } },
    { ...s, candidate: { ...s.candidate, comparisons: [{ ...c, orderedPageMatches: true }] } },
    { ...s, measured: [{ ...m, result: { ...m.result, nbHits: 2 } }] },
    { ...s, readerSurface: null },
    { ...s, archivedAt: now + 1 },
  ])
    await expect(run(JSON.stringify(rejected))).rejects.toThrow();
  await expect(run(JSON.stringify(s), Array(16).fill("f".repeat(64)))).rejects.toThrow("conflicts");
});
