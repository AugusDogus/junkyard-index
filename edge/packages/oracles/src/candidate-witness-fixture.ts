import { buyerHourFixture, vin } from "./buyer-hour-fixture.ts";
import { digest, encodeCandidateReply, requestDigest } from "./candidate-slot.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";

export const workerVersion = "3b9273e6-f19e-4095-92df-1cc362cf9caa";
const fixture = buyerHourFixture(0);
export const buyer = JSON.stringify(fixture);
export const now = fixture.source.capturedAt + 100;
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

export const checkpoint = { revision: "a".repeat(64), acceptedDays: 0, latestCommitMs: null };

export function supplement(other = false) {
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
