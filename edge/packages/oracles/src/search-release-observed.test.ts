import { expect, test } from "bun:test";
import { Effect } from "effect";
import { buyerHourFixture, iso, vin } from "./buyer-hour-fixture.ts";
import { buyer, checkpoint, now, supplement } from "./candidate-witness-fixture.ts";
import type { CandidateHourInput } from "./candidate-witness-hour.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { observeReleaseWindow } from "./search-release-observed.ts";
import {
  workerVersion,
  releaseHourFixture,
  postgresRosterDigest,
  releaseVins,
  releaseWindowFixture,
} from "./search-release-fixture.ts";
import { digest } from "./candidate-slot.ts";

const fixture = (): (CandidateHourInput | null)[] =>
  Array.from({ length: 48 }, (_, i) => ({ buyer: JSON.stringify(buyerHourFixture(i)) }));

const run = (inputs: readonly (CandidateHourInput | null)[]) =>
  Effect.runPromise(observeReleaseWindow(inputs, [workerVersion]));

const s = supplement();

const roster = Array.from({ length: 16 }, (_, i) =>
  i === 0 ? (s.measured[0]?.receiptSha256 ?? null) : null,
);

test("joins globally unique physical pages to independently confirmed slots and real clocks", async () => {
  const inputs = fixture();
  inputs[0] = { buyer, supplement: JSON.stringify(s), slotDigests: roster };
  const proof = await run(inputs);
  expect(proof.pages).toHaveLength(48);
  expect(proof.pages[0]).toMatchObject({
    hour: 0,
    ordinal: 0,
    receivedAt: WINDOW_START + HOUR_MS / 2,
    backendAt: WINDOW_START + HOUR_MS / 2,
    sentAt: WINDOW_START + HOUR_MS / 2,
    candidate: {
      status: "measured",
      startedAt: now,
      request: { spec: { terms: ["audi"], page: 0 }, hidden: [] },
      measurement: { result: { hits: [{ objectID: vin }] } },
      before: checkpoint,
      after: checkpoint,
    },
  });
  expect(proof.days[0]).toMatchObject({
    completeNonemptyPages: 24,
    stableCorroboratedPages: 1,
    missingCandidatePages: 23,
  });
  expect(proof.sourceSummary.recordedBackendEvidenceSufficient).toBe(true);
  inputs[0] = { buyer, supplement: JSON.stringify(s) };
  inputs[24] = null;
  const missing = await run(inputs);
  expect(missing.pages[0]?.candidate).toEqual({
    status: "unknown",
    reason: "relay-digest-unconfirmed",
  });
  expect(missing.days[1].missingBuyerHours).toEqual([24]);
  expect(missing.sourceSummary.recordedBackendEvidenceSufficient).toBe(false);
});

test("does not qualify checkpoint drift, out-of-snapshot replies, or malformed relay rosters", async () => {
  const inputs = fixture();

  const compare = async (report: typeof s) => {
    inputs[0] = { buyer, supplement: JSON.stringify(report), slotDigests: roster };

    return (await run(inputs)).pages[0]?.candidate;
  };

  expect(
    await compare({
      ...s,
      candidate: {
        ...s.candidate,
        status: "candidate-checkpoint-changed",
        after: { ...checkpoint, acceptedDays: 1 },
      },
    }),
  ).toEqual({ status: "unknown", reason: "candidate-checkpoint-changed" });
  expect(
    await compare({ ...s, startedAt: now + 1, delayFromHourCloseMs: s.delayFromHourCloseMs + 1 }),
  ).toEqual({ status: "unknown", reason: "measurement-outside-snapshot" });
  inputs[0] = { buyer, supplement: JSON.stringify(s), slotDigests: roster.slice(0, 1) };
  await expect(run(inputs)).rejects.toThrow("16-slot");
});

test("carries ambiguity across midnight when two receiver buckets claim the same physical batch", async () => {
  const inputs = fixture();
  const boundary = WINDOW_START + 24 * HOUR_MS;

  for (const index of [23, 24]) {
    const h = buyerHourFixture(index);

    const packet = h.redis.bucket.records[0],
      log = h.logs.logs[0];

    if (!packet || !log) throw Error("Missing fixture packet.");
    packet.receivedAt = index === 23 ? boundary - 100 : boundary + 100;
    packet.submission.sentAt = packet.receivedAt;
    log.timestamp = iso(boundary - 1000);
    inputs[index] = { buyer: JSON.stringify(h) };
  }

  const proof = await run(inputs);
  expect(proof.pages).toHaveLength(46);
  expect(proof.sourceSummary.ambiguousBatches).toBe(2);
  expect(proof.days[0].ambiguousBatches).toBe(2);
  expect(proof.days[1].ambiguousBatches).toBe(1);
  expect(proof.sourceSummary.recordedBackendEvidenceSufficient).toBe(false);
});

test("extracts eight observed slots without upgrading the other forty hours", async () => {
  const inputs = releaseWindowFixture([0, 3, 6, 9, 12, 15, 18, 21], {
    observed: releaseVins,
    returned: [...releaseVins].reverse(),
  });

  const result = await run(inputs);
  expect(new Set(result.pages.map((p) => p.buyerSha256)).size).toBe(48);
  expect(result.days[0]).toMatchObject({ stableCorroboratedPages: 8, completePages: 24 });
  expect(result.days[1]).toMatchObject({ stableCorroboratedPages: 0, completePages: 24 });
  expect(result.pages[0]?.candidate).toMatchObject({
    status: "measured",
    comparison: {
      orderedPageMatches: false,
      currentEligibilityAgrees: true,
      missingFromPage: 0,
      extraOnPage: 0,
      independent: { sha256: postgresRosterDigest(releaseVins) },
    },
  });
  expect(postgresRosterDigest(releaseVins)).toBe(
    digest('["1FTPW14596K123456", "1FTPW14596K123457"]'),
  );
});

test("records the final source hour even when the Worker executes after UTC midnight", async () => {
  const hours = fixture();
  const last = releaseHourFixture(23);
  hours[23] = last.input;
  const observed = await run(hours);
  const page = observed.pages.find((p) => p.hour === 23);

  if (!page || page.candidate.status !== "measured")
    throw Error("Missing measured final source hour.");
  const midnight = WINDOW_START + 24 * HOUR_MS;
  expect(page.backendAt).toBeLessThan(midnight);
  expect(page.candidate.startedAt).toBeGreaterThan(midnight);
  expect(observed.days[0].stableCorroboratedPages).toBe(1);
});
