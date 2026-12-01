import { buyerHourFixture, iso, vin } from "./buyer-hour-fixture.ts";
import { checkpoint, workerVersion } from "./candidate-witness-fixture.ts";
import { digest, encodeCandidateReply, requestDigest } from "./candidate-slot.ts";
import type { CandidateHourInput } from "./candidate-witness-hour.ts";
import type { CandidateWitness } from "./candidate-witness-receipt.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";

export { workerVersion };

export const releaseVins = [vin, "1FTPW14596K123457"] as const;

type Options = {
  observed?: readonly string[];
  returned?: readonly string[];
  eligible?: readonly string[];
  observedCount?: number;
  backendAt?: number;
  sentAt?: number;
  receivedAt?: number;
};

// Postgres json_agg(text ORDER BY text COLLATE "C") places a space after each comma.
export const postgresRosterDigest = (vins: readonly string[]) =>
  digest(
    "[" +
      [...vins]
        .sort()
        .map((v) => JSON.stringify(v))
        .join(", ") +
      "]",
  );

export function releaseHourFixture(index: number, options: Options = {}) {
  const h = buyerHourFixture(index),
    observed = options.observed ?? [vin],
    returned = options.returned ?? observed,
    eligible = options.eligible ?? returned;

  const record = h.redis.bucket.records[0],
    log = h.logs.logs[0],
    page = record?.submission.pages[0];

  if (!record || !log || !page) throw Error("Missing synthetic source receipt.");
  const sentAt = options.sentAt ?? record.submission.sentAt;
  record.submission.sentAt = sentAt;
  record.receivedAt = options.receivedAt ?? sentAt;
  log.timestamp = iso(options.backendAt ?? Math.floor(sentAt / 1000) * 1000);
  page.total = options.observedCount ?? observed.length;
  page.orderedVins = [...observed];
  page.mounted.positions = observed.map((_, pos) => pos);

  if (!observed.length) Object.assign(page, { mounted: undefined });
  log.responseBody = JSON.stringify({
    results: [
      {
        page: 0,
        hitsPerPage: 24,
        nbHits: page.total,
        hits: observed.map((objectID) => ({ objectID })),
        exhaustiveNbHits: true,
      },
    ],
  });

  const buyer = JSON.stringify(h),
    buyerSha256 = digest(buyer),
    archivedAt = h.source.capturedAt,
    startedAt = archivedAt + 100,
    finishedAt = startedAt + 2;

  const request = {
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
  };

  const result = {
    nbHits: eligible.length,
    elapsedMs: 1,
    hits: returned.map((objectID) => ({ objectID, source: "row52" as const })),
  };

  const m = {
    slot: 0,
    requestSha256: requestDigest(request),
    challenge: digest("synthetic-snapshot-" + index),
    startedAt,
    finishedAt: startedAt + 1,
    elapsedMs: result.elapsedMs,
    result,
  };

  const receiptSha256 = digest(
    encodeCandidateReply({
      version: 1,
      windowStart: WINDOW_START,
      index,
      buyerSha256,
      workerVersion,
      ...m,
    }),
  );

  const ids = new Set(returned),
    old = new Set(observed);

  const witness: CandidateWitness = {
    version: 1,
    windowStart: WINDOW_START,
    index,
    buyerSha256,
    workerVersion,
    archivedAt,
    startedAt,
    finishedAt,
    delayFromHourCloseMs: startedAt - (WINDOW_START + (index + 1) * HOUR_MS),
    crossedNextHourClose: false,
    readerSurface: {
      scoped: true,
      temporaryObjects: true,
      notification: true,
      largeObjectCreation: true,
    },
    measured: [{ ...m, receiptSha256 }],
    candidate: {
      hourIndex: index,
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
          elapsedMs: 1,
          observedCount: page.total,
          candidateCount: result.nbHits,
          observedPrecision: "exact",
          slot: 0,
          orderedPageMatches: JSON.stringify(observed) === JSON.stringify(returned),
          missingFromPage: observed.filter((x) => !ids.has(x)).length,
          extraOnPage: returned.filter((x) => !old.has(x)).length,
          independent: {
            n: eligible.length,
            missing: 0,
            unexpected: 0,
            sha256: postgresRosterDigest(eligible),
          },
          workerMatchesSqlPage: true,
          workerReturnedExcluded: 0,
          currentEligibilityAgrees: true,
        },
      ],
    },
  };

  const input: CandidateHourInput = {
    buyer,
    supplement: JSON.stringify(witness),
    slotDigests: Array.from({ length: 16 }, (_, s) => (s === 0 ? receiptSha256 : null)),
  };

  return { input, witness, hour: h, request };
}

export function releaseWindowFixture(measuredHours: readonly number[], options: Options = {}) {
  const measured = new Set(measuredHours);

  return Array.from({ length: 48 }, (_, i) => {
    const { input } = releaseHourFixture(i, options);

    return measured.has(i) ? input : { buyer: input.buyer };
  });
}
