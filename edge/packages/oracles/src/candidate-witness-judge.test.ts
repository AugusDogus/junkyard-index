import { expect, test } from "bun:test";
import { Effect } from "effect";
import { buyerHourFixture, vin } from "./buyer-hour-fixture.ts";
import { digest, encodeCandidateReply, requestDigest } from "./candidate-slot.ts";
import { judgeCandidateWindow } from "./candidate-witness-judge.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";

const workerVersion = "3b9273e6-f19e-4095-92df-1cc362cf9caa";
const fixture = buyerHourFixture(0);
const buyer = JSON.stringify(fixture);
const now = fixture.source.capturedAt + 100;
const buyerSha256 = digest(buyer);

const requestSha256 = requestDigest({
  spec: {
    terms: ["audi"],
    makes: [],
    models: [],
    yardNames: [],
    service: null,
    earliestArrival: null,
    minimumYear: null,
    maximumYear: null,
    page: 0,
    hitsPerPage: 24,
  },
  hidden: [],
});

const checkpoint = { revision: "a".repeat(64), acceptedDays: 0, latestCommitMs: null };

function supplement(other = false) {
  const id = other ? "1FTPW14596K123457" : vin;

  const stage = {
    version: 1,
    windowStart: WINDOW_START,
    index: 0,
    buyerSha256,
    slot: 0,
    challenge: "b".repeat(64),
    requestSha256,
    workerVersion,
    startedAt: now,
    finishedAt: now + 1,
    result: { nbHits: 1, elapsedMs: 1, hits: [{ objectID: id, source: "row52" }] },
  } as const;

  const m = {
    slot: 0,
    challenge: stage.challenge,
    requestSha256,
    startedAt: stage.startedAt,
    finishedAt: stage.finishedAt,
    elapsedMs: 1,
    result: stage.result,
    receiptSha256: digest(encodeCandidateReply(stage)),
  };

  return {
    version: 1,
    windowStart: WINDOW_START,
    index: 0,
    buyerSha256,
    workerVersion,
    archivedAt: fixture.source.capturedAt,
    startedAt: now,
    finishedAt: now + 2,
    delayFromHourCloseMs: now - WINDOW_START - HOUR_MS,
    crossedNextHourClose: false,
    readerSurface: {
      scoped: true,
      temporaryObjects: true,
      largeObjectCreation: true,
      notification: true,
    },
    measured: [m],
    candidate: {
      hourIndex: 0,
      matchedPages: 1,
      unmatchedOrPartialPages: 0,
      scanLimit: 2,
      workerRequestLimit: 16,
      grantIdentity: "unverified",
      observedInventoryGeneration: "unverified",
      gatedDays: 0,
      status: "candidate-checkpoint-stable",
      before: checkpoint,
      after: checkpoint,
      unavailable: [],
      comparisons: [
        {
          record: 0,
          ordinal: 0,
          logRow: 0,
          slot: 0,
          elapsedMs: 1,
          observedCount: 1,
          observedPrecision: "exact",
          candidateCount: 1,
          orderedPageMatches: !other,
          missingFromPage: Number(other),
          extraOnPage: Number(other),
          independent: { n: 1, missing: 0, unexpected: 0, sha256: digest(JSON.stringify([id])) },
          workerMatchesSqlPage: true,
          workerReturnedExcluded: 0,
          currentEligibilityAgrees: true,
        },
      ],
    },
  };
}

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
