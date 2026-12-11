import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { expect, test } from "bun:test";
import type { IngestionSourceDay } from "./contracts.ts";
import {
  dueSources,
  MAX_ATTEMPTS_PER_DAY,
  nextRetryAt,
  parseEnabledSources,
  passComplete,
  RETRY_DELAY_MS,
} from "./schedule.ts";

const T0 = Date.parse("2026-12-11T07:00:00Z");

const dayRow = (overrides: Partial<IngestionSourceDay>): IngestionSourceDay => ({
  source: "aero",
  day: "2026-12-11",
  attempts: 1,
  published: false,
  validationRejected: false,
  lastStartedAt: T0,
  lastCompletedAt: T0 + 10_000,
  lastRunId: "run-1",
  lastError: null,
  ...overrides,
});

test("parseEnabledSources supports wildcards, deduplicated wave lists, and safe empty default", () => {
  expect(parseEnabledSources(undefined)).toEqual([]);
  expect(parseEnabledSources("   ")).toEqual([]);
  expect(parseEnabledSources("*")).toEqual(activeIngestionSources);
  expect(parseEnabledSources("all")).toEqual(activeIngestionSources);
  expect(parseEnabledSources("aero, army, aero, unknown_source")).toEqual(["aero", "army"]);
});

test("dueSources respects pause flags, published state, validation rejections, attempt cap, and retry delay", () => {
  const enabled = ["aero", "army", "aviation", "calton", "central", "chaz"] as const;
  const paused = new Set(["chaz"]);

  const days: IngestionSourceDay[] = [
    dayRow({ source: "aero", published: true }),
    dayRow({ source: "army", validationRejected: true }),
    dayRow({ source: "aviation", attempts: MAX_ATTEMPTS_PER_DAY }),
    dayRow({ source: "calton", attempts: 1, lastStartedAt: T0, lastCompletedAt: T0 + 5_000 }),
  ];

  // Immediately after T0: only "central" (no attempts yet) is due; "calton" is waiting out retry delay.
  expect(
    dueSources({ days, enabledSources: enabled, pausedSources: paused, nowMs: T0 + 60_000 }),
  ).toEqual(["central"]);

  expect(nextRetryAt({ days, enabledSources: enabled, pausedSources: paused })).toBe(
    T0 + 5_000 + RETRY_DELAY_MS,
  );
  expect(passComplete({ days, enabledSources: enabled, pausedSources: paused })).toBe(false);

  // After retry delay elapses, "calton" becomes due again alongside "central".
  expect(
    dueSources({
      days,
      enabledSources: enabled,
      pausedSources: paused,
      nowMs: T0 + 5_000 + RETRY_DELAY_MS,
    }),
  ).toEqual(["calton", "central"]);
});

test("passComplete turns true once every non-paused enabled source is published, rejected, or exhausted", () => {
  const enabled = ["aero", "army", "aviation", "chaz"] as const;
  const paused = new Set(["chaz"]);

  const days: IngestionSourceDay[] = [
    dayRow({ source: "aero", published: true }),
    dayRow({ source: "army", validationRejected: true }),
    dayRow({ source: "aviation", attempts: MAX_ATTEMPTS_PER_DAY }),
  ];

  expect(passComplete({ days, enabledSources: enabled, pausedSources: paused })).toBe(true);
  expect(nextRetryAt({ days, enabledSources: enabled, pausedSources: paused })).toBeNull();
});
