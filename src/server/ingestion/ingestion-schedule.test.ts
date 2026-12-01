import { describe, expect, test } from "bun:test";
import { IngestionSchedule } from "./ingestion-schedule";

const now = new Date("2026-11-02T12:00:00.000Z");
const hoursAgo = (hours: number) => now.getTime() - hours * 60 * 60 * 1000;

describe("IngestionSchedule.dueSources", () => {
  test("starts every enabled source that has not run today", () => {
    expect(
      IngestionSchedule.dueSources({
        days: [],
        enabledSources: ["row52", "pyp", "pullnsave"],
        now,
      }),
    ).toEqual(["row52", "pyp", "pullnsave"]);
  });

  test("skips published and disabled sources", () => {
    expect(
      IngestionSchedule.dueSources({
        days: [
          {
            source: "row52",
            published: true,
            attempts: 1,
            lastStartedAt: hoursAgo(5),
            lastCompletedAt: null,
            validationRejected: false,
          },
        ],
        enabledSources: ["row52", "pyp"],
        now,
      }),
    ).toEqual(["pyp"]);
  });

  test("retries a failed source after the delay and stops at the daily limit", () => {
    const failed = (attempts: number, hours: number) => ({
      source: "pullnsave",
      published: false,
      attempts,
      lastStartedAt: hoursAgo(hours),
      lastCompletedAt: null,
      validationRejected: false,
    });
    const due = (day: ReturnType<typeof failed>) =>
      IngestionSchedule.dueSources({
        days: [day],
        enabledSources: ["pullnsave"],
        now,
      });

    expect(due(failed(1, 1))).toEqual([]);
    expect(due(failed(1, 2))).toEqual(["pullnsave"]);
    expect(due(failed(IngestionSchedule.maxAttemptsPerDay, 10))).toEqual([]);
  });

  test("waits twice as long before the last attempt", () => {
    // Dec 1: URG's AWS balancer answered 503 from 07:33 to about 11:40 UTC.
    // Each attempt failed in a minute, so 2-hour retries spent all three by
    // 11:35; a 4-hour wait before the last one would have reached 13:35.
    const days = [
      {
        source: "aviation",
        published: false,
        attempts: 2,
        lastStartedAt: hoursAgo(3),
        lastCompletedAt: hoursAgo(3),
        validationRejected: false,
      },
    ];
    const params = { days, enabledSources: ["aviation"] as const };
    expect(IngestionSchedule.dueSources({ ...params, now })).toEqual([]);
    expect(IngestionSchedule.nextRetryAt(params)).toBe(hoursAgo(-1));
    expect(
      IngestionSchedule.dueSources({
        ...params,
        now: new Date(hoursAgo(-1)),
      }),
    ).toEqual(["aviation"]);
  });
});

describe("IngestionSchedule.passComplete", () => {
  const day = (source: string, published: boolean, attempts: number) => ({
    source,
    published,
    attempts,
    lastStartedAt: hoursAgo(1),
    lastCompletedAt: null,
    validationRejected: false,
  });

  test("stays open while any enabled source can still run today", () => {
    expect(
      IngestionSchedule.passComplete({
        days: [day("row52", true, 1), day("pullnsave", false, 1)],
        enabledSources: ["row52", "pullnsave"],
      }),
    ).toBe(false);
    expect(
      IngestionSchedule.passComplete({
        days: [day("row52", true, 1)],
        enabledSources: ["row52", "pyp"],
      }),
    ).toBe(false);
  });

  test("closes once every enabled source published or used its attempts", () => {
    expect(
      IngestionSchedule.passComplete({
        days: [
          day("row52", true, 1),
          day("pullnsave", false, IngestionSchedule.maxAttemptsPerDay),
        ],
        enabledSources: ["row52", "pullnsave"],
      }),
    ).toBe(true);
  });
});

describe("IngestionSchedule.nextRetryAt", () => {
  test("returns the earliest retry of a source that can still run today", () => {
    expect(
      IngestionSchedule.nextRetryAt({
        days: [
          {
            source: "row52",
            published: true,
            attempts: 1,
            lastStartedAt: hoursAgo(1),
            lastCompletedAt: null,
            validationRejected: false,
          },
          {
            source: "pyp",
            published: false,
            attempts: 1,
            lastStartedAt: hoursAgo(1),
            lastCompletedAt: null,
            validationRejected: false,
          },
          {
            source: "pullnsave",
            published: false,
            attempts: 1,
            lastStartedAt: hoursAgo(1.5),
            lastCompletedAt: null,
            validationRejected: false,
          },
          {
            source: "ipullupull",
            published: false,
            attempts: IngestionSchedule.maxAttemptsPerDay,
            lastStartedAt: hoursAgo(1.9),
            lastCompletedAt: null,
            validationRejected: false,
          },
        ],
        enabledSources: ["row52", "pyp", "pullnsave", "ipullupull"],
      }),
    ).toBe(hoursAgo(1.5) + IngestionSchedule.retryDelayMs);
    expect(
      IngestionSchedule.nextRetryAt({ days: [], enabledSources: ["row52"] }),
    ).toBeNull();
  });
});

test("validation rejection ends automatic attempts for the day", () => {
  const days = [
    {
      source: "pyp",
      published: false,
      attempts: 1,
      lastStartedAt: hoursAgo(5),
      lastCompletedAt: hoursAgo(4),
      validationRejected: true,
    },
  ];
  const params = { days, enabledSources: ["pyp"] as const };
  expect(IngestionSchedule.dueSources({ ...params, now })).toEqual([]);
  expect(IngestionSchedule.nextRetryAt(params)).toBeNull();
  expect(IngestionSchedule.passComplete(params)).toBe(true);
});

test("a long transient failure waits two hours after completion", () => {
  const params = {
    days: [
      {
        source: "pyp",
        published: false,
        attempts: 1,
        lastStartedAt: hoursAgo(5),
        lastCompletedAt: hoursAgo(0.25),
        validationRejected: false,
      },
    ],
    enabledSources: ["pyp"] as const,
  };
  expect(IngestionSchedule.dueSources({ ...params, now })).toEqual([]);
  expect(IngestionSchedule.nextRetryAt(params)).toBe(
    hoursAgo(0.25) + IngestionSchedule.retryDelayMs,
  );
});
