import { expect, test } from "bun:test";
import { Effect } from "effect";
import { decodeChesterfieldRateJournal, judgeChesterfieldRate } from "./chesterfield-rate.ts";
import {
  type Journal,
  type Attempt,
  type Run,
  dayMs,
  yards,
  uuid,
  digest,
  baselineDay,
  combinedDay,
  journal,
} from "./chesterfield-rate.test-support.ts";

const baseline = journal(baselineDay);
const combined = journal(combinedDay);

function judge(actual = combined, before = baseline) {
  return Effect.runSync(
    Effect.gen(function* () {
      return yield* judgeChesterfieldRate(
        yield* decodeChesterfieldRateJournal(before),
        yield* decodeChesterfieldRateJournal(actual),
      );
    }),
  );
}

function changeRun(input: Journal, change: Partial<Run>): Journal {
  return {
    ...input,
    writers: input.writers.map((writer) => ({
      ...writer,
      runs: writer.runs.map((run) => ({ ...run, ...change })),
    })),
  };
}

function changeAttempt(input: Journal, ordinal: number, change: Partial<Attempt>): Journal {
  return {
    ...input,
    attempts: input.attempts.map((row) => (row.ordinal === ordinal ? { ...row, ...change } : row)),
  };
}

test("a closed replay counts operator searches once, links each photo hop to one yard and separates project storage", () => {
  const report = judge();
  expect(report.verdict).toBe("passed");
  expect(report.failures).toEqual([]);
  expect(report.totals.actual.count).toBe(8);
  expect(report.shared.actual.count).toBe(1);
  expect(report.projectStorage.actual.httpErrors).toBe(1);
  expect(report.native.actual.redirects).toBe(3);
  expect(report.native.actual.minimumStartGapMs).toBe(2_000);
  expect(report.native.actual.minimumIdleGapMs).toBe(1_900);
  expect(report.yards.map((row) => [row.name, row.baseline.count, row.actual.count])).toEqual(
    yards.map((yard) => [yard, 2, 2]),
  );
  expect(report.unknown.actual.count).toBe(0);
  expect(report.liveGateDays).toBe(0);
  expect(report.combinedRunIds).toHaveLength(2);
});

test("deduplicates identical copies of physical attempts and rejects conflicting evidence or ordinals", () => {
  expect(
    judge({ ...combined, attempts: [...combined.attempts, ...combined.attempts] }).verdict,
  ).toBe("passed");
  const first = combined.attempts[0];

  if (!first) throw new Error("Missing catalog attempt.");
  expect(
    judge({ ...combined, attempts: [...combined.attempts, { ...first, method: "GET" }] }).verdict,
  ).toBe("unproved");
  expect(judge(changeAttempt(combined, 2, { ordinal: 1 })).verdict).toBe("unproved");
});

test("charges an extra candidate retry even on transport failure and counts failed responses", () => {
  const attempt = combined.attempts[0];
  const candidate = combined.writers[1]?.runs[0];

  if (!attempt || !candidate) throw new Error("Missing synthetic candidate run.");

  const retry = {
    ...attempt,
    runId: candidate.id,
    id: uuid(200),
    outcome: { kind: "unanswered" },
  } as const;

  const report = judge({
    ...combined,
    writers: combined.writers.map((writer) =>
      writer.stack === "vercel"
        ? writer
        : {
            ...writer,
            chargedAttempts: 1,
            runs: [{ ...candidate, chargedAttempts: 1 }],
          },
    ),
    attempts: [...combined.attempts, retry],
  });

  expect(report.verdict).toBe("increased");
  expect(report.totals.actual.count).toBe(9);
  expect(report.shared.actual.unanswered).toBe(1);
  expect(report.projectStorage.actual.httpErrors).toBe(1);
});

test("rejects faster dispatch and shorter idle gaps at unchanged counts", () => {
  const row = combined.attempts[1];

  if (!row?.sentAtMs) throw new Error("Missing timed dispatch.");
  expect(judge(changeAttempt(combined, 1, { sentAtMs: row.sentAtMs - 500 })).verdict).toBe(
    "increased",
  );
  expect(judge(changeAttempt(combined, 1, { finishedAtMs: row.sentAtMs + 500 })).verdict).toBe(
    "increased",
  );
});

test("an unbound photo, redirect or project receipt cannot prove yard counts", () => {
  for (const report of [
    judge(changeAttempt(combined, 1, { urlSha256: digest(50) })),
    judge(changeAttempt(combined, 2, { redirectFrom: null })),
    judge(changeAttempt(combined, 2, { urlSha256: digest(60) })),
    judge(changeRun(combined, { storeAttemptIds: [] })),
  ]) {
    expect(report.verdict).toBe("unproved");
    expect(report.unknown.actual.count).toBeGreaterThan(0);
  }
});

test("requires original time intervals, full UTC-day seals and closed same-day runs", () => {
  const start = Date.parse(combinedDay + "T00:00:00Z");

  for (const report of [
    judge(combined, changeAttempt(baseline, 0, { sentAtMs: null, finishedAtMs: null })),
    judge(changeAttempt(combined, 0, { finishedAtMs: null })),
    judge(changeRun(combined, { closedAtMs: null })),
    judge(changeRun(combined, { openedAtMs: start - 1 })),
    judge(changeAttempt(combined, 0, { sentAtMs: start + dayMs })),
    judge(changeRun(combined, { closedAtMs: start + dayMs + 1 })),
    judge({
      ...combined,
      writers: combined.writers.map((writer) => ({ ...writer, untilMs: start + 60_000 })),
    }),
    judge({
      ...combined,
      writers: combined.writers.map((writer) => ({ ...writer, closedAtMs: null })),
    }),
    judge({ ...combined, writers: combined.writers.slice(0, 1) }),
    judge(changeRun(combined, { chargedAttempts: 0 })),
    judge({ ...combined, utcDay: baselineDay }),
  ])
    expect(report.verdict).toBe("unproved");
});

test("an unaccounted attempt and conflicting native donor owners leave the day unproved", () => {
  const donor = combined.writers[0]?.runs[0]?.donors[0];

  if (!donor) throw new Error("Missing native donor.");
  expect(judge(changeAttempt(combined, 0, { runId: uuid(999) })).verdict).toBe("unproved");
  expect(
    judge(changeRun(combined, { donors: [donor, { ...donor, yard: "Southside" }] })).verdict,
  ).toBe("unproved");
  expect(
    Effect.runSyncExit(decodeChesterfieldRateJournal({ ...combined, yard: "Richmond" }))._tag,
  ).toBe("Failure");
});
