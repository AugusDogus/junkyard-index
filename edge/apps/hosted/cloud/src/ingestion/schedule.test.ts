import { deriveSharedOriginGroupBySource } from "@junkyard-index/inventory/shared-upstream-servers";
import { activeIngestionSources, IngestionSource } from "@junkyard-index/inventory/source";
import { expect, test } from "bun:test";
import type { IngestionSourceDay } from "./contracts.ts";
import {
  activeLargeSlotNames,
  activeLargeSources,
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  classifyIngestionFailure,
  CONTAINER_UNAVAILABLE_COOLDOWN_MS,
  countsAsExternalFailure,
  dueSources,
  EXTERNAL_FAILURE_ALERT_THRESHOLD,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
  formatInternalRetryCapExceededError,
  formatInternalRetryError,
  formatStorageUnavailableCooldownError,
  hasSavedCheckpointError,
  IN_FLIGHT_CONFLICT_WINDOW_MS,
  INTERNAL_RETRY_BACKOFF_MS,
  INTERNAL_RETRY_DELAY_MS,
  internalRetryDelayMs,
  isCheckpointResumeError,
  isExternalRefusalError,
  isInternalIngestionError,
  LARGE_IN_FLIGHT_WINDOW_MS,
  MARATHON_CHECKPOINT_ATTEMPTS,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  MAX_CONCURRENT_LARGE_SOURCES,
  MAX_CHECKPOINT_COOLDOWN_MS,
  MAX_CONSECUTIVE_INTERNAL_RETRIES,
  nextRetryAt,
  parseConsecutiveInternalRetries,
  parseContainerUnavailableDeferrals,
  parseEnabledSources,
  parseStorageUnavailableDeferrals,
  partitionPassExecutions,
  partitionPassLanes,
  passComplete,
  REFUSAL_RETRY_BASE_DELAY_MS,
  REFUSAL_RETRY_MAX_DELAY_MS,
  refusalRetryDelayMs,
  RETRY_DELAY_MS,
  retryDelayMsForDay,
  selectPassBatch,
  selectPassSources,
  sharedOriginConcurrencyLimit,
  sharedOriginGroup,
  STALE_AFTER_MS,
  STALE_IN_FLIGHT_TAKEOVER_MS,
  STORAGE_UNAVAILABLE_COOLDOWN_MS,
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
  expect(parseEnabledSources("aero, aviation, aero, unknown_source")).toEqual(["aero", "aviation"]);
});

test("dueSources respects pause flags, published state, validation rejections, daily safety ceiling, and retry delay", () => {
  const enabled = ["aero", "army", "aviation", "calton", "central", "chaz"] as const;
  const paused = new Set(["chaz"]);

  const days: IngestionSourceDay[] = [
    dayRow({ source: "aero", published: true }),
    dayRow({ source: "army", validationRejected: true }),
    dayRow({ source: "aviation", attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY }),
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

  // After retry delay elapses, "calton" becomes due again behind untouched "central".
  expect(
    dueSources({
      days,
      enabledSources: enabled,
      pausedSources: paused,
      nowMs: T0 + 5_000 + RETRY_DELAY_MS,
    }),
  ).toEqual(["central", "calton"]);
});

test("passComplete turns true once every non-paused enabled source is published, rejected, or hits the daily safety ceiling", () => {
  const enabled = ["aero", "army", "aviation", "chaz"] as const;
  const paused = new Set(["chaz"]);

  const days: IngestionSourceDay[] = [
    dayRow({ source: "aero", published: true }),
    dayRow({ source: "army", validationRejected: true }),
    dayRow({ source: "aviation", attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY }),
  ];

  expect(passComplete({ days, enabledSources: enabled, pausedSources: paused })).toBe(true);
  expect(nextRetryAt({ days, enabledSources: enabled, pausedSources: paused })).toBeNull();
});

test("an empty or entirely paused wave cannot complete an ingestion pass", () => {
  const params = { days: [], pausedSources: new Set(["army"]) };
  expect(passComplete({ ...params, enabledSources: [] })).toBe(false);
  expect(passComplete({ ...params, enabledSources: ["army"] })).toBe(false);
  expect(parseEnabledSources("brandywine")).toEqual([]);
  expect(parseEnabledSources("upullitne,brandywine")).toEqual(["upullitne"]);
  expect(parseEnabledSources("upickitaz")).toEqual(["upickitaz"]);
  expect(parseEnabledSources("genesismetalrecycling")).toEqual(["genesismetalrecycling"]);
  expect(parseEnabledSources("wangelinsparts")).toEqual(["wangelinsparts"]);
});

test("an unresolved start remains held within the takeover window, becomes due after takeover, and explicit holdOpen stays held", () => {
  const unresolvedParams = {
    days: [dayRow({ lastCompletedAt: null })],
    enabledSources: ["aero"] as const,
    pausedSources: new Set<string>(),
  };

  expect(dueSources({ ...unresolvedParams, nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS - 1 })).toEqual(
    [],
  );
  expect(dueSources({ ...unresolvedParams, nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS })).toEqual([
    "aero",
  ]);
  expect(nextRetryAt(unresolvedParams)).toBeNull();
  expect(passComplete(unresolvedParams)).toBe(false);

  const holdOpenParams = {
    days: [
      dayRow({
        lastCompletedAt: null,
        lastError:
          "Supplier requested a cooldown of 60000 ms. Reconcile the original attempt before resuming.",
      }),
    ],
    enabledSources: ["aero"] as const,
    pausedSources: new Set<string>(),
  };

  expect(dueSources({ ...holdOpenParams, nowMs: T0 + RETRY_DELAY_MS * 2 })).toEqual([]);
  expect(nextRetryAt(holdOpenParams)).toBeNull();
  expect(passComplete(holdOpenParams)).toBe(false);
});

test("manual requests may only narrow a wave, never enroll or repeat sources", () => {
  expect(selectPassSources([], ["army"])).toBeNull();
  expect(selectPassSources(["aero"], ["aero", "army"])).toBeNull();
  expect(selectPassSources(["aero", "army"], ["army", "army"])).toEqual(["army"]);
  expect(selectPassSources(["aero"], [])).toEqual([]);
  expect(selectPassSources(["aero"])).toEqual(["aero"]);
});

test("the general scheduler covers army and partsgalore alongside all active sources", () => {
  for (const wave of ["*", "all", "aero,army,partsgalore"]) {
    const enabled = parseEnabledSources(wave);
    expect(enabled).toContain("army");
    expect(selectPassSources(enabled, ["army"])).toEqual(["army"]);
    expect(enabled).toContain("partsgalore");
    expect(selectPassSources(enabled, ["partsgalore"])).toEqual(["partsgalore"]);
  }
});

test("checkpoint-saved soft-deadline stops resume on the next pass up to the continuation cap", () => {
  const paused = new Set<string>();

  const resumable = dayRow({
    source: "calton",
    attempts: EXTERNAL_FAILURE_ALERT_THRESHOLD,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 13 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  expect(
    dueSources({
      days: [resumable],
      enabledSources: ["calton"],
      pausedSources: paused,
      nowMs: T0 + 13 * 60_000 + CHECKPOINT_RESUME_DELAY_MS,
    }),
  ).toEqual(["calton"]);

  const exhausted = { ...resumable, attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY };

  expect(
    dueSources({
      days: [exhausted],
      enabledSources: ["calton"],
      pausedSources: paused,
      nowMs: T0 + 24 * 60 * 60_000,
    }),
  ).toEqual([]);
  expect(
    passComplete({ days: [exhausted], enabledSources: ["calton"], pausedSources: paused }),
  ).toBe(true);
});

test("dueSources drains active checkpoints depth-first before starting untouched sources or failure retries", () => {
  const paused = new Set<string>();

  const deeperCheckpoint = dayRow({
    source: "pontiac",
    attempts: 5,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 11 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const olderShallowCheckpoint = dayRow({
    source: "calton",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 11 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const fresherShallowCheckpoint = dayRow({
    source: "central",
    attempts: 2,
    lastStartedAt: T0 + 30 * 60_000,
    lastCompletedAt: T0 + 41 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const failureRetry = dayRow({
    source: "allied",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: "HTTP 502",
  });

  expect(
    dueSources({
      days: [deeperCheckpoint, olderShallowCheckpoint, fresherShallowCheckpoint, failureRetry],
      enabledSources: ["allied", "calton", "central", "pontiac", "budget"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + RETRY_DELAY_MS,
    }),
  ).toEqual(["pontiac", "central", "calton", "budget", "allied"]);
});

test("selectPassBatch admits up to k=2 concurrent large sources alongside small sources while honoring explicit requests", () => {
  const large = new Set(["pyp", "hollanderstores", "byot"] as const);

  expect(MAX_CONCURRENT_LARGE_SOURCES).toBe(2);

  // Leading large source runs concurrently with a second large source AND small sources.
  expect(
    selectPassBatch({
      due: ["pyp", "central", "hollanderstores", "budget", "byot"],
      maxSources: 8,
      largeSources: large,
    }),
  ).toEqual(["pyp", "central", "hollanderstores", "budget"]);

  // Even when dozens of small sources sit ahead of large sources at 04:00Z,
  // selectPassBatch reserves k=2 large slots alongside small sources.
  expect(
    selectPassBatch({
      due: ["central", "budget", "aero", "harrys", "pyp", "hollanderstores", "byot"],
      maxSources: 4,
      largeSources: large,
    }),
  ).toEqual(["central", "budget", "pyp", "hollanderstores"]);

  // Explicit operator requests still respect MAX_CONCURRENT_LARGE_SOURCES so
  // they never double-book a busy large container slot (small sources still run).
  expect(
    selectPassBatch({
      due: ["central", "pyp", "hollanderstores", "byot"],
      maxSources: 8,
      largeSources: large,
      explicitRequest: true,
    }),
  ).toEqual(["central", "pyp", "hollanderstores"]);
});

test("dueSources honors checkpoint cooldown duration before resuming a 429-paused source", () => {
  const paused = new Set<string>();

  const cooled = dayRow({
    source: "whitebradstreet",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  expect(
    dueSources({
      days: [cooled],
      enabledSources: ["whitebradstreet"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + 299_999,
    }),
  ).toEqual([]);

  expect(
    dueSources({
      days: [cooled],
      enabledSources: ["whitebradstreet"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + 300_000,
    }),
  ).toEqual(["whitebradstreet"]);
});

test("partitionPassLanes enforces per-group concurrency (1 for vinplus/urg:66.42.115.19, 2 for urg:aws) while balancing unrelated sources", () => {
  const lanes = partitionPassLanes(
    ["pickers", "joliet", "aero", "uwrench", "calton", "scotts", "budget"],
    2,
  );

  expect(lanes).toHaveLength(2);
  const pickersLane = lanes.findIndex((lane) => lane.includes("pickers"));
  expect(lanes[pickersLane]).toContain("joliet");
  expect(lanes[pickersLane]).toContain("uwrench");

  // urg:aws allows 2 concurrent lanes, so calton and scotts spread across both lanes.
  const caltonLane = lanes.findIndex((lane) => lane.includes("calton"));
  const scottsLane = lanes.findIndex((lane) => lane.includes("scotts"));
  expect(caltonLane).not.toBe(scottsLane);

  // Unrelated sources still balance across both lanes.
  expect(lanes[0]?.length).toBeGreaterThan(0);
  expect(lanes[1]?.length).toBeGreaterThan(0);
});

test("dueSources defers shared-origin peers while a peer is actively in flight within the conflict window", () => {
  const paused = new Set<string>();

  const inFlight = dayRow({
    source: "pickers",
    lastStartedAt: T0,
    lastCompletedAt: null,
  });

  expect(
    dueSources({
      days: [inFlight],
      enabledSources: ["pickers", "joliet", "uwrench", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["aero"]);

  // Once an unresolved start ages past the conflict/takeover window, both the
  // stale source (for takeover) and its peers are unblocked.
  expect(
    dueSources({
      days: [inFlight],
      enabledSources: ["pickers", "joliet", "aero"],
      pausedSources: paused,
      nowMs: T0 + IN_FLIGHT_CONFLICT_WINDOW_MS,
    }),
  ).toEqual(["pickers", "joliet", "aero"]);
});

test("untouched large sources are not starved by rate-limited cooldown checkpoints or marathon soft-deadline crawls", () => {
  const paused = new Set<string>();
  const large = new Set(["pullnsave", "hollanderstores", "urgiis"] as const);

  const marathon = dayRow({
    source: "weberbrothers",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 6 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const activeShortCheckpoint = dayRow({
    source: "central",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 6 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const cooldown = dayRow({
    source: "joliet",
    attempts: 15,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 15_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const failureRetry = dayRow({
    source: "allied",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: "HTTP 502",
  });

  // Short-lived soft-deadline checkpoint still drains first, then untouched sources
  // (including large sources), then bounded 2h failure retries, then marathon
  // soft-deadline checkpoints, then rate-limited cooldown checkpoints.
  const orderedWithShort = dueSources({
    days: [marathon, activeShortCheckpoint, cooldown, failureRetry],
    enabledSources: [
      "joliet",
      "weberbrothers",
      "pullnsave",
      "hollanderstores",
      "central",
      "allied",
    ],
    pausedSources: paused,
    nowMs: T0 + 6 * 60_000 + RETRY_DELAY_MS,
  });

  expect(orderedWithShort).toEqual([
    "central",
    "pullnsave",
    "hollanderstores",
    "allied",
    "weberbrothers",
    "joliet",
  ]);

  // Once no short soft-deadline checkpoint is active, untouched large sources lead the
  // queue and get selected solo instead of being starved behind VinPlus cooldowns or
  // marathon soft-deadline checkpoints.
  const orderedWithoutShort = dueSources({
    days: [marathon, cooldown, failureRetry],
    enabledSources: ["joliet", "weberbrothers", "pullnsave", "hollanderstores", "urgiis", "allied"],
    pausedSources: paused,
    nowMs: T0 + 6 * 60_000 + RETRY_DELAY_MS,
  });

  expect(orderedWithoutShort).toEqual([
    "pullnsave",
    "hollanderstores",
    "urgiis",
    "allied",
    "weberbrothers",
    "joliet",
  ]);

  expect(
    selectPassBatch({
      due: orderedWithoutShort,
      maxSources: 12,
      largeSources: large,
    }),
  ).toEqual(["pullnsave", "hollanderstores", "allied", "weberbrothers", "joliet"]);
});

test("rate-limited cooldown loops cannot starve marathon soft-deadline crawls or older cooldown peers", () => {
  const paused = new Set<string>();

  const marathonLarge = dayRow({
    source: "urgiis",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS,
    lastStartedAt: T0 + 20 * 60_000,
    lastCompletedAt: T0 + 27 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const recentHighAttemptCooldown = dayRow({
    source: "littleton",
    attempts: 35,
    lastStartedAt: T0 + 30 * 60_000,
    lastCompletedAt: T0 + 30 * 60_000 + 15_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const olderLowAttemptCooldown = dayRow({
    source: "calton",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 30_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  expect(
    dueSources({
      days: [marathonLarge, recentHighAttemptCooldown, olderLowAttemptCooldown],
      enabledSources: ["littleton", "urgiis", "calton"],
      pausedSources: paused,
      nowMs: T0 + 40 * 60_000,
    }),
  ).toEqual(["urgiis", "calton", "littleton"]);
});

test("bounded failure retries run ahead of marathon checkpoints and 429 cooldown loops so large transient retries are not starved all day", () => {
  const paused = new Set<string>();
  const large = new Set(["pullnsave", "calton", "vinplus", "urgiis"] as const);

  const marathon = dayRow({
    source: "urgiis",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 10,
    lastStartedAt: T0 + RETRY_DELAY_MS,
    lastCompletedAt: T0 + RETRY_DELAY_MS + 7 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const cooldownLoop = dayRow({
    source: "vinplus",
    attempts: 2,
    lastStartedAt: T0 + RETRY_DELAY_MS,
    lastCompletedAt: T0 + RETRY_DELAY_MS + 10_000,
    lastError: formatCheckpointCooldownError(600_000),
  });

  const transientRetry = dayRow({
    source: "pullnsave",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 15_000,
    lastError: "Container returned HTTP 500: transient upstream 503",
  });

  const due = dueSources({
    days: [marathon, cooldownLoop, transientRetry],
    enabledSources: ["urgiis", "vinplus", "pullnsave"],
    pausedSources: paused,
    nowMs: T0 + RETRY_DELAY_MS + 620_000,
  });

  expect(due).toEqual(["pullnsave", "urgiis", "vinplus"]);
  expect(selectPassBatch({ due, maxSources: 12, largeSources: large })).toEqual([
    "pullnsave",
    "urgiis",
  ]);
});

test("dueSources holds shared-origin peers while any peer is in an active cooldown window", () => {
  const paused = new Set<string>();

  const jolietCooled = dayRow({
    source: "joliet",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  // While joliet's 5m cooldown is active, untouched and due VinPlus peers must wait
  // while unrelated sources still run.
  expect(
    dueSources({
      days: [jolietCooled],
      enabledSources: ["joliet", "littleton", "pickers", "uwrench", "aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + 299_999,
    }),
  ).toEqual(["aero"]);

  // Once joliet's cooldown expires, VinPlus peers unblock and selectPassBatch picks only one.
  const unblocked = dueSources({
    days: [jolietCooled],
    enabledSources: ["joliet", "littleton", "pickers", "aero"],
    pausedSources: paused,
    nowMs: T0 + 10_000 + 300_000,
  });

  expect(unblocked).toEqual(["littleton", "pickers", "aero", "joliet"]);
  expect(
    selectPassBatch({
      due: unblocked,
      maxSources: 4,
      largeSources: new Set(),
    }),
  ).toEqual(["littleton", "aero"]);
});

test("shared-origin cooldown escalates exponentially as multiple peers hit 429 and caps at 60m", () => {
  const paused = new Set<string>();

  const joliet = dayRow({
    source: "joliet",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const littleton = dayRow({
    source: "littleton",
    attempts: 2,
    lastStartedAt: T0 + 6 * 60_000,
    lastCompletedAt: T0 + 6 * 60_000 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  // 2 peers in cooldown -> 2x base cooldown (10m) from latest completion (T0 + 6m10s -> T0 + 16m10s).
  expect(
    dueSources({
      days: [joliet, littleton],
      enabledSources: ["joliet", "littleton", "pickers", "aero"],
      pausedSources: paused,
      nowMs: T0 + 16 * 60_000 + 9_999,
    }),
  ).toEqual(["aero"]);

  expect(
    dueSources({
      days: [joliet, littleton],
      enabledSources: ["joliet", "littleton", "pickers", "aero"],
      pausedSources: paused,
      nowMs: T0 + 16 * 60_000 + 10_000,
    }),
  ).toEqual(["pickers", "aero", "joliet", "littleton"]);

  // 4 peers in cooldown including vinplus (10m base) -> 8x capped at MAX_CHECKPOINT_COOLDOWN_MS (60m).
  const pickers = dayRow({
    source: "pickers",
    attempts: 2,
    lastStartedAt: T0 + 17 * 60_000,
    lastCompletedAt: T0 + 17 * 60_000 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const vinplus = dayRow({
    source: "vinplus",
    attempts: 2,
    lastStartedAt: T0 + 38 * 60_000,
    lastCompletedAt: T0 + 38 * 60_000 + 10_000,
    lastError: formatCheckpointCooldownError(600_000),
  });

  expect(
    dueSources({
      days: [joliet, littleton, pickers, vinplus],
      enabledSources: ["joliet", "littleton", "pickers", "vinplus", "pipes"],
      pausedSources: paused,
      nowMs: T0 + 38 * 60_000 + 10_000 + MAX_CHECKPOINT_COOLDOWN_MS - 1,
    }),
  ).toEqual([]);

  expect(
    dueSources({
      days: [joliet, littleton, pickers, vinplus],
      enabledSources: ["joliet", "littleton", "pickers", "vinplus", "pipes"],
      pausedSources: paused,
      nowMs: T0 + 38 * 60_000 + 10_000 + MAX_CHECKPOINT_COOLDOWN_MS,
    }),
  ).toEqual(["pipes", "joliet", "littleton", "pickers", "vinplus"]);

  expect(
    nextRetryAt({
      days: [joliet, littleton],
      enabledSources: ["joliet", "littleton"],
      pausedSources: paused,
    }),
  ).toBe(T0 + 10_000 + 600_000);

  // Once a peer publishes, remaining single peer drops back to 1x base cooldown.
  expect(
    dueSources({
      days: [{ ...joliet, published: true, lastError: null }, littleton],
      enabledSources: ["joliet", "littleton", "pickers"],
      pausedSources: paused,
      nowMs: T0 + 6 * 60_000 + 10_000 + 300_000,
    }),
  ).toEqual(["pickers", "littleton"]);
});

test("multi-pass sources retain bounded failure retries after checkpoint passes and stop at the failure or total cap", () => {
  const paused = new Set<string>();

  // Northwest ran 4 soft-deadline checkpoint passes, then failed once on pass 5.
  const firstFailureAfterCheckpoints = dayRow({
    source: "northwest",
    attempts: 5,
    failedAttempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5 * 60_000,
    lastError: "Closing Northwest make graph changed",
  });

  // Still waits out the 2h retry delay.
  expect(
    dueSources({
      days: [firstFailureAfterCheckpoints],
      enabledSources: ["northwest"],
      pausedSources: paused,
      nowMs: T0 + 5 * 60_000 + RETRY_DELAY_MS - 1,
    }),
  ).toEqual([]);
  expect(
    nextRetryAt({
      days: [firstFailureAfterCheckpoints],
      enabledSources: ["northwest"],
      pausedSources: paused,
    }),
  ).toBe(T0 + 5 * 60_000 + RETRY_DELAY_MS);
  expect(
    passComplete({
      days: [firstFailureAfterCheckpoints],
      enabledSources: ["northwest"],
      pausedSources: paused,
    }),
  ).toBe(false);

  // After 2h retry delay, it is due again and sorts ahead of a 2nd-failure peer.
  const secondFailure = dayRow({
    source: "aplus",
    attempts: 2,
    failedAttempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5 * 60_000,
    lastError: "HTTP 500",
  });

  expect(
    dueSources({
      days: [secondFailure, firstFailureAfterCheckpoints],
      enabledSources: ["aplus", "northwest"],
      pausedSources: paused,
      nowMs: T0 + 5 * 60_000 + RETRY_DELAY_MS,
    }),
  ).toEqual(["northwest", "aplus"]);

  // Reaching 3+ external failures does NOT stop retries; source remains due after 2h spacing.
  const pastThreeFailures = {
    ...firstFailureAfterCheckpoints,
    attempts: 15,
    failedAttempts: EXTERNAL_FAILURE_ALERT_THRESHOLD,
  };

  expect(
    dueSources({
      days: [pastThreeFailures],
      enabledSources: ["northwest"],
      pausedSources: paused,
      nowMs: T0 + 5 * 60_000 + RETRY_DELAY_MS - 1,
    }),
  ).toEqual([]);
  expect(
    dueSources({
      days: [pastThreeFailures],
      enabledSources: ["northwest"],
      pausedSources: paused,
      nowMs: T0 + 5 * 60_000 + RETRY_DELAY_MS,
    }),
  ).toEqual(["northwest"]);
  expect(
    passComplete({
      days: [pastThreeFailures],
      enabledSources: ["northwest"],
      pausedSources: paused,
    }),
  ).toBe(false);

  // Reaching MAX_CHECKPOINT_ATTEMPTS_PER_DAY still caps retries as the daily safety ceiling.
  const exhaustedByTotalCap = {
    ...firstFailureAfterCheckpoints,
    attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
    failedAttempts: 1,
  };

  expect(
    dueSources({
      days: [exhaustedByTotalCap],
      enabledSources: ["northwest"],
      pausedSources: paused,
      nowMs: T0 + 24 * 60 * 60_000,
    }),
  ).toEqual([]);
  expect(
    passComplete({
      days: [exhaustedByTotalCap],
      enabledSources: ["northwest"],
      pausedSources: paused,
    }),
  ).toBe(true);
});

test("activeLargeSources caps concurrent large sources at k=2 across overlapping cron ticks while small sources keep running", () => {
  const large = new Set(["calton", "byot", "weberbrothers", "pyp"] as const);

  const caltonInFlight = dayRow({
    source: "calton",
    attempts: 10,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastRunId: "cf-calton-2026-12-11-1000-pool-large-1",
    lastError: null,
  });

  const byotInFlight = dayRow({
    source: "byot",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastRunId: "cf-byot-2026-12-11-1000-pool-large-2",
    lastError: null,
  });

  const smallInFlight = dayRow({
    source: "aero",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastError: null,
  });

  // 1 active large source -> 1 remaining large slot + small sources still admitted.
  expect(
    activeLargeSources({
      days: [caltonInFlight],
      largeSources: large,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["calton"]);

  expect(
    activeLargeSlotNames({
      days: [caltonInFlight],
      largeSources: large,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(new Set(["pool-large-1"]));

  expect(
    selectPassBatch({
      due: ["chesterfield", "pratt", "byot", "weberbrothers"],
      maxSources: 12,
      largeSources: large,
      days: [caltonInFlight],
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["chesterfield", "pratt", "byot"]);

  // 2 active large sources -> 0 additional large sources admitted, while small sources still run!
  expect(
    activeLargeSources({
      days: [caltonInFlight, byotInFlight],
      largeSources: large,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["calton", "byot"]);

  expect(
    selectPassBatch({
      due: ["chesterfield", "pratt", "pyp", "weberbrothers"],
      maxSources: 12,
      largeSources: large,
      days: [caltonInFlight, byotInFlight],
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["chesterfield", "pratt"]);

  // Explicit operator requests MUST respect busy large slots (hold pyp while
  // both large slots are busy; small source chesterfield still runs).
  expect(
    selectPassBatch({
      due: ["pyp", "chesterfield"],
      maxSources: 12,
      largeSources: large,
      explicitRequest: true,
      activeLargeCount: 2,
    }),
  ).toEqual(["chesterfield"]);

  // Non-large in-flight sources do not count toward large concurrency.
  expect(
    activeLargeSources({
      days: [smallInFlight],
      largeSources: large,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual([]);

  // 13m-old active large source (still within PASS_OUTER_TIMEOUT_MS = 13.5m) still counts as in-flight!
  expect(LARGE_IN_FLIGHT_WINDOW_MS).toBeGreaterThan(13.5 * 60_000);
  expect(LARGE_IN_FLIGHT_WINDOW_MS).toBe(STALE_IN_FLIGHT_TAKEOVER_MS);
  expect(
    activeLargeSources({
      days: [caltonInFlight],
      largeSources: large,
      nowMs: T0 + 13 * 60_000,
    }),
  ).toEqual(["calton"]);

  // Completed large sources or expired windows free their slots cleanly.
  expect(
    activeLargeSources({
      days: [{ ...caltonInFlight, lastCompletedAt: T0 + 7 * 60_000 }],
      largeSources: large,
      nowMs: T0 + 7 * 60_000 + 1_000,
    }),
  ).toEqual([]);

  expect(
    activeLargeSources({
      days: [caltonInFlight],
      largeSources: large,
      nowMs: T0 + LARGE_IN_FLIGHT_WINDOW_MS,
    }),
  ).toEqual([]);
});

test("urg:aws allows 2 concurrent sources while blocking a 3rd and preserving refusal-cooldown backoff", () => {
  const paused = new Set<string>();
  const urgAwsSources = ["calton", "central", "aviation", "jimsimport", "scotts"] as const;

  expect(sharedOriginConcurrencyLimit("urg:aws")).toBe(2);
  expect(sharedOriginConcurrencyLimit("urg:66.42.115.19")).toBe(1);
  expect(sharedOriginConcurrencyLimit("vinplus")).toBe(1);
  expect(sharedOriginConcurrencyLimit("heavytruckparts")).toBe(1);

  // Single tick: selectPassBatch admits 2 urg:aws sources (calton + central) and blocks 3rd (aviation).
  expect(
    selectPassBatch({
      due: [...urgAwsSources, "aero"],
      maxSources: 12,
      largeSources: new Set(["calton"]),
    }),
  ).toEqual(["calton", "central", "aero"]);

  // Explicit operator batch with all 5 urg:aws sources across 4 lanes caps distinct urg:aws lanes at 2.
  const lanes = partitionPassLanes([...urgAwsSources, "aero"], 4);
  const urgAwsSet = new Set<string>(urgAwsSources);
  const urgLaneIndices = new Set<number>();

  for (const [index, lane] of lanes.entries()) {
    if (lane.some((source) => urgAwsSet.has(source))) {
      urgLaneIndices.add(index);
    }
  }

  expect(urgLaneIndices.size).toBe(2);

  // While 1 urg:aws source (calton) is in flight, a 2nd peer (central) is due,
  // and selectPassBatch admits only 1 more urg:aws source (blocking 3rd: aviation).
  const caltonInFlight = dayRow({
    source: "calton",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: null,
  });

  const dueWithOneInFlight = dueSources({
    days: [caltonInFlight],
    enabledSources: [...urgAwsSources, "aero"],
    pausedSources: paused,
    nowMs: T0 + 2 * 60_000,
  });

  expect(dueWithOneInFlight).toEqual(["central", "aviation", "jimsimport", "scotts", "aero"]);
  expect(
    selectPassBatch({
      due: dueWithOneInFlight,
      maxSources: 12,
      largeSources: new Set(["calton"]),
      days: [caltonInFlight],
      nowMs: T0 + 2 * 60_000,
    }),
  ).toEqual(["central", "aero"]);

  // While 2 urg:aws sources (calton + central) are in flight, a 3rd (aviation) is blocked!
  const centralInFlight = dayRow({
    source: "central",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: null,
  });

  expect(
    dueSources({
      days: [caltonInFlight, centralInFlight],
      enabledSources: [...urgAwsSources, "aero"],
      pausedSources: paused,
      nowMs: T0 + 2 * 60_000,
    }),
  ).toEqual(["aero"]);

  // Active 403/429 refusal cooldown on any urg:aws peer still holds off the whole group.
  const scottsCooldown = dayRow({
    source: "scotts",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  expect(
    dueSources({
      days: [scottsCooldown],
      enabledSources: [...urgAwsSources, "aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + 60_000,
    }),
  ).toEqual(["aero"]);

  // Once the 403/refusal cooldown elapses (or when an urg:aws peer holds an HTTP 403 error),
  // urg:aws automatically falls back from concurrency 2 to 1 until the refusal clears!
  const afterCooldownMs = T0 + 10_000 + 300_000;

  const dueAfterRefusal = dueSources({
    days: [scottsCooldown],
    enabledSources: [...urgAwsSources, "aero"],
    pausedSources: paused,
    nowMs: afterCooldownMs,
  });

  expect(
    selectPassBatch({
      due: dueAfterRefusal,
      maxSources: 12,
      largeSources: new Set(["calton"]),
      days: [scottsCooldown],
      nowMs: afterCooldownMs,
    }),
  ).toEqual(["calton", "aero"]);

  // Direct HTTP 403 error on an urg:aws peer also drops concurrency from 2 to 1:
  // with 1 urg:aws peer in flight (calton), a 2nd peer (central) is blocked!
  const scottsHttp403 = dayRow({
    source: "scotts",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: "Container returned HTTP 403: Access Denied",
  });

  expect(
    dueSources({
      days: [scottsHttp403, caltonInFlight],
      enabledSources: [...urgAwsSources, "aero"],
      pausedSources: paused,
      nowMs: T0 + 2 * 60_000,
    }),
  ).toEqual(["aero"]);

  expect(
    selectPassBatch({
      due: ["calton", "central", "aviation", "aero"],
      maxSources: 12,
      largeSources: new Set(["calton"]),
      days: [scottsHttp403],
      nowMs: T0 + 2 * 60_000,
    }),
  ).toEqual(["calton", "aero"]);

  // Once the refusing peer clears its error (advances/publishes), urg:aws restores to 2!
  const scottsCleared = { ...scottsHttp403, lastError: CHECKPOINT_RESUME_ERROR };

  expect(
    selectPassBatch({
      due: ["calton", "central", "aviation", "aero"],
      maxSources: 12,
      largeSources: new Set(["calton"]),
      days: [scottsCleared],
      nowMs: T0 + 2 * 60_000,
    }),
  ).toEqual(["calton", "central", "aero"]);
});

test("container-unavailable chunk-1 deferrals retry after 60s without blocking shared-origin peers or exhausting sources", () => {
  const paused = new Set<string>();
  const deferredError = formatContainerUnavailableCooldownError(2);

  expect(parseContainerUnavailableDeferrals(deferredError)).toBe(2);
  expect(parseContainerUnavailableDeferrals(formatCheckpointCooldownError(60_000))).toBe(0);

  const scottsDeferred = dayRow({
    source: "scotts",
    attempts: 4,
    failedAttempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: deferredError,
  });

  // Before 60s elapse, scotts waits out its 60s deferral while shared-origin peers remain unblocked.
  expect(
    dueSources({
      days: [scottsDeferred],
      enabledSources: ["scotts", "central", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + CONTAINER_UNAVAILABLE_COOLDOWN_MS - 1,
    }),
  ).toEqual(["central", "aero"]);

  // After 60s elapse, scotts becomes due again and does not double an unrelated peer's 429 cooldown.
  const centralRateLimited = dayRow({
    source: "central",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  expect(
    dueSources({
      days: [scottsDeferred],
      enabledSources: ["scotts"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + CONTAINER_UNAVAILABLE_COOLDOWN_MS,
    }),
  ).toEqual(["scotts"]);

  expect(
    nextRetryAt({
      days: [scottsDeferred, centralRateLimited],
      enabledSources: ["central"],
      pausedSources: paused,
    }),
  ).toBe(T0 + 10_000 + 300_000);
});

test("storage-unavailable deferrals preserve saved-checkpoint resumability, retry after 60s, demote repeated deferrals behind untouched sources, and do not trip rate-limit group backoff", () => {
  const paused = new Set<string>();
  const firstDeferralError = formatStorageUnavailableCooldownError(1);
  const repeatedDeferralError = formatStorageUnavailableCooldownError(2);

  expect(isCheckpointResumeError(repeatedDeferralError)).toBe(true);
  expect(hasSavedCheckpointError(repeatedDeferralError)).toBe(true);
  expect(parseStorageUnavailableDeferrals(repeatedDeferralError)).toBe(2);
  expect(parseStorageUnavailableDeferrals(formatContainerUnavailableCooldownError(2))).toBe(0);
  expect(parseContainerUnavailableDeferrals(repeatedDeferralError)).toBe(0);

  const caltonFirstDeferred = dayRow({
    source: "calton",
    attempts: 1,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: firstDeferralError,
  });

  // Waits out its 60s cooldown without blocking shared-origin peers (urg:aws).
  expect(
    dueSources({
      days: [caltonFirstDeferred],
      enabledSources: ["calton", "central", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + STORAGE_UNAVAILABLE_COOLDOWN_MS - 1,
    }),
  ).toEqual(["central", "aero"]);

  // First storage deferral keeps saved-progress priority ahead of untouched fresh sources.
  expect(
    dueSources({
      days: [caltonFirstDeferred],
      enabledSources: ["calton", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + STORAGE_UNAVAILABLE_COOLDOWN_MS,
    }),
  ).toEqual(["calton", "aero"]);

  // Repeated storage or container deferrals (>= 2 or >= MARATHON_CHECKPOINT_ATTEMPTS)
  // demote to priority tier 8 behind untouched stale and fresh large sources.
  const large = new Set<IngestionSource>(["pyp", "calton", "pullnsave"]);

  const lastPublishedAt = new Map<IngestionSource, number>([
    ["pyp", T0 - 96 * 60 * 60_000],
    ["calton", T0 - 72 * 60 * 60_000],
    ["pullnsave", T0 - 12 * 60 * 60_000],
  ]);

  const stuckStorageLarge = dayRow({
    source: "pyp",
    attempts: 60,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: repeatedDeferralError,
  });

  const stuckContainerLarge = dayRow({
    source: "pullnsave",
    attempts: 2,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: formatContainerUnavailableCooldownError(2),
  });

  expect(
    dueSources({
      days: [stuckStorageLarge, stuckContainerLarge],
      enabledSources: ["pyp", "calton", "pullnsave"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + STORAGE_UNAVAILABLE_COOLDOWN_MS,
      lastPublishedAt,
      largeSources: large,
    }),
  ).toEqual(["calton", "pyp", "pullnsave"]);
});

test("pratt and urgiis share the urg:66.42.115.19 origin group so Cloudways 66.42.115.19 is never crawled concurrently", () => {
  const paused = new Set<string>();

  // partitionPassLanes keeps pratt and urgiis in the same lane even on explicit operator runs.
  const lanes = partitionPassLanes(["pratt", "urgiis", "aero", "budget"], 4);
  const sharedLane = lanes.findIndex((lane) => lane.includes("pratt"));
  expect(sharedLane).toBeGreaterThanOrEqual(0);
  expect(lanes[sharedLane]).toContain("urgiis");

  // selectPassBatch never admits both pratt and urgiis into the same non-large batch.
  expect(
    selectPassBatch({
      due: ["pratt", "urgiis", "aero"],
      maxSources: 12,
      largeSources: new Set(),
    }),
  ).toEqual(["pratt", "aero"]);

  // While pratt is in flight (even though pratt is not a large source), urgiis waits.
  const prattInFlight = dayRow({
    source: "pratt",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: null,
  });

  expect(
    dueSources({
      days: [prattInFlight],
      enabledSources: ["pratt", "urgiis", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["aero"]);

  // While pratt is in a mid-crawl 403 cooldown, urgiis waits out the cooldown too.
  const prattCooldown = dayRow({
    source: "pratt",
    attempts: 4,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 60_000,
    lastError: formatCheckpointCooldownError(600_000),
  });

  expect(
    dueSources({
      days: [prattCooldown],
      enabledSources: ["pratt", "urgiis", "aero"],
      pausedSources: paused,
      nowMs: T0 + 60_000 + 300_000,
    }),
  ).toEqual(["aero"]);

  // While urgiis is in cooldown, pratt waits as well.
  const urgiisCooldown = dayRow({
    source: "urgiis",
    attempts: 3,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 60_000,
    lastError: formatCheckpointCooldownError(600_000),
  });

  expect(
    dueSources({
      days: [urgiisCooldown],
      enabledSources: ["pratt", "urgiis", "aero"],
      pausedSources: paused,
      nowMs: T0 + 60_000 + 300_000,
    }),
  ).toEqual(["aero"]);
});

test("starved early non-storm cooldown checkpoints promote ahead of marathons while multi-peer storms and chronic cooldown loops stay behind", () => {
  const paused = new Set<string>();
  const large = new Set(["hollanderstores", "weberbrothers", "calton", "byot", "urgiis"] as const);

  // Reproduces 2026-12-19: hollanderstores, weberbrothers, and calton each hit a single
  // 5m cooldown at att=2 and then starved behind pontiac/urgiis marathons for 10+ hours.
  const calton = dayRow({
    source: "calton",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 60_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const weberbrothers = dayRow({
    source: "weberbrothers",
    attempts: 2,
    lastStartedAt: T0 + 25 * 60_000,
    lastCompletedAt: T0 + 26 * 60_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const hollanderstores = dayRow({
    source: "hollanderstores",
    attempts: 2,
    lastStartedAt: T0 + 45 * 60_000,
    lastCompletedAt: T0 + 46 * 60_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  // Chronic high-attempt single-source cooldown must NOT promote ahead of marathons.
  const chazChronic = dayRow({
    source: "chaz",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 6,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 30_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  // Multi-peer shared-origin 429 storm (vinplus + joliet) must NOT promote ahead of marathons.
  const vinplusStorm = dayRow({
    source: "vinplus",
    attempts: 2,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 20_000,
    lastError: formatCheckpointCooldownError(600_000),
  });

  const jolietStorm = dayRow({
    source: "joliet",
    attempts: 2,
    lastStartedAt: T0 + 5 * 60_000,
    lastCompletedAt: T0 + 5 * 60_000 + 20_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  const pontiacMarathon = dayRow({
    source: "pontiac",
    attempts: 29,
    lastStartedAt: T0 + 4 * 60 * 60_000,
    lastCompletedAt: T0 + 4 * 60 * 60_000 + 7 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const nowMs = T0 + 5 * 60 * 60_000;

  const due = dueSources({
    days: [
      calton,
      weberbrothers,
      hollanderstores,
      chazChronic,
      vinplusStorm,
      jolietStorm,
      pontiacMarathon,
    ],
    enabledSources: [
      "pontiac",
      "chaz",
      "vinplus",
      "joliet",
      "hollanderstores",
      "weberbrothers",
      "calton",
    ],
    pausedSources: paused,
    nowMs,
  });

  expect(due).toEqual([
    "calton",
    "weberbrothers",
    "hollanderstores",
    "pontiac",
    "vinplus",
    "chaz",
    "joliet",
  ]);
  expect(selectPassBatch({ due, maxSources: 12, largeSources: large })).toEqual([
    "calton",
    "weberbrothers",
    "pontiac",
    "vinplus",
    "chaz",
  ]);
});

test("marathon soft-deadline checkpoints rotate oldest-completed first so non-large or deep marathons cannot starve sibling large marathons", () => {
  const paused = new Set<string>();
  const large = new Set(["byot", "urgiis"] as const);

  const byot = dayRow({
    source: "byot",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 7 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const urgiis = dayRow({
    source: "urgiis",
    attempts: 35,
    lastStartedAt: T0 + 2 * 60 * 60_000,
    lastCompletedAt: T0 + 2 * 60 * 60_000 + 7 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const pontiac = dayRow({
    source: "pontiac",
    attempts: 29,
    lastStartedAt: T0 + 2 * 60 * 60_000 + 10 * 60_000,
    lastCompletedAt: T0 + 2 * 60 * 60_000 + 17 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const due = dueSources({
    days: [byot, urgiis, pontiac],
    enabledSources: ["pontiac", "urgiis", "byot"],
    pausedSources: paused,
    nowMs: T0 + 2 * 60 * 60_000 + 20 * 60_000,
  });

  expect(due).toEqual(["byot", "urgiis", "pontiac"]);
  expect(selectPassBatch({ due, maxSources: 12, largeSources: large })).toEqual([
    "byot",
    "urgiis",
    "pontiac",
  ]);
});

test("partitionPassExecutions assigns k=2 large sources to dedicated pool-large-1 and pool-large-2 slots alongside small container and HTTP lanes", () => {
  const containerSet = new Set([
    "allied",
    "vanderhaags",
    "northwest",
    "urgiis",
    "pyp",
    "calton",
    "central",
    "aviation",
  ]);

  const largeSet = new Set<IngestionSourceDay["source"]>(["urgiis", "pyp", "calton", "byot"]);
  const isHttpSource = (source: IngestionSourceDay["source"]) => !containerSet.has(source);

  const lanes = partitionPassExecutions({
    batch: [
      "pyp",
      "calton",
      "allied",
      "central",
      "northwest",
      "pontiac",
      "chesterfield",
      "harrys",
      "oemgarage",
      "chaz",
      "aero",
    ],
    isHttpSource,
    largeSources: largeSet,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  const largeContainerLanes = lanes.filter((lane) => lane.slotName.startsWith("pool-large-"));
  const smallContainerLanes = lanes.filter((lane) => /^pool-[0-9]+$/u.test(lane.slotName));
  const httpLanes = lanes.filter((lane) => lane.kind === "http");

  expect(largeContainerLanes).toEqual([
    { kind: "container", slotName: "pool-large-1", sources: ["pyp"] },
    { kind: "container", slotName: "pool-large-2", sources: ["calton"] },
  ]);
  expect(smallContainerLanes.map((lane) => lane.slotName)).toEqual(["pool-0", "pool-1"]);
  expect(smallContainerLanes.flatMap((lane) => lane.sources).sort()).toEqual([
    "allied",
    "central",
    "northwest",
  ]);
  expect(httpLanes).toHaveLength(6);
  expect(httpLanes.flatMap((lane) => lane.sources).sort()).toEqual([
    "aero",
    "chaz",
    "chesterfield",
    "harrys",
    "oemgarage",
    "pontiac",
  ]);

  // Overlapping tick with pool-large-1 busy assigns the next large container source to pool-large-2.
  const nextTickLanes = partitionPassExecutions({
    batch: ["pyp", "aero"],
    isHttpSource,
    largeSources: largeSet,
    busyLargeSlots: new Set(["pool-large-1"]),
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  expect(nextTickLanes).toEqual([
    { kind: "container", slotName: "pool-large-2", sources: ["pyp"] },
    { kind: "http", slotName: "http-0", sources: ["aero"] },
  ]);

  // Large pure-HTTP source (byot) gets its own http-large-1 lane so it never blocks small HTTP lanes.
  const mixedLargeLanes = partitionPassExecutions({
    batch: ["pyp", "byot", "aero"],
    isHttpSource,
    largeSources: largeSet,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  expect(mixedLargeLanes).toEqual([
    { kind: "container", slotName: "pool-large-1", sources: ["pyp"] },
    { kind: "http", slotName: "http-large-1", sources: ["byot"] },
    { kind: "http", slotName: "http-0", sources: ["aero"] },
  ]);

  // Explicit operator batch with cross-runner limit-1 conflict group (urgiis container + pratt HTTP)
  // keeps both serialized in the same lane so 66.42.115.19 is never hit concurrently.
  const crossGroupLanes = partitionPassExecutions({
    batch: ["urgiis", "pratt", "aero"],
    isHttpSource,
    largeSources: largeSet,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  const sharedLane = crossGroupLanes.find((lane) => lane.sources.includes("urgiis"));
  expect(sharedLane).toEqual({
    kind: "container",
    slotName: "pool-large-1",
    sources: ["urgiis", "pratt"],
  });
  expect(crossGroupLanes.filter((lane) => lane.kind === "http").flatMap((l) => l.sources)).toEqual([
    "aero",
  ]);

  // Explicit operator batch with calton (large, urg:aws) + central & aviation (small, urg:aws):
  // calton takes 1 urg:aws lane (pool-large-1), so central and aviation serialize in 1 small lane (total urg:aws = 2).
  const urgAwsExplicit = partitionPassExecutions({
    batch: ["calton", "central", "aviation"],
    isHttpSource,
    largeSources: largeSet,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  expect(urgAwsExplicit).toEqual([
    { kind: "container", slotName: "pool-large-1", sources: ["calton"] },
    { kind: "container", slotName: "pool-0", sources: ["central", "aviation"] },
  ]);
});

test("freshness-first ordering puts >36h stale and never-published sources before fresh sources, oldest first", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-23T04:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSourceDay["source"], number>([
    ["row52", hoursAgo(20)], // fresh (<=36h)
    ["pyp", hoursAgo(36)], // boundary: exactly 36h is still fresh
    ["hollanderstores", hoursAgo(40)], // stale (>36h)
    ["byot", hoursAgo(90)], // stale, older than hollanderstores
    ["urgiis", hoursAgo(120)], // stale, oldest published
    // "calton" omitted => never published => counts as oldest stale
  ]);

  const due = dueSources({
    days: [],
    enabledSources: ["row52", "pyp", "hollanderstores", "byot", "urgiis", "calton"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  expect(due).toEqual(["calton", "urgiis", "byot", "hollanderstores", "pyp", "row52"]);
});

test("among >36h stale sources, active checkpoints and resumeDays carryover progress run ahead of cold starts even past MARATHON_CHECKPOINT_ATTEMPTS", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-23T06:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSourceDay["source"], number>([
    ["row52", hoursAgo(18)], // fresh
    ["hollanderstores", hoursAgo(65)], // stale with marathon checkpoint today (>=10 att)
    ["urgiis", hoursAgo(126)], // stale with prior-day RESUME_DAYS carryover (no row yet today)
    ["byot", hoursAgo(150)], // stale cold start (older than urgiis & hollanderstores)
    // "calton" omitted => never published cold start
  ]);

  const hollanderMarathon = dayRow({
    source: "hollanderstores",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 8,
    lastStartedAt: nowMs - 8 * 60_000,
    lastCompletedAt: nowMs - 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const due = dueSources({
    days: [hollanderMarathon],
    enabledSources: ["row52", "calton", "byot", "hollanderstores", "urgiis"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
    resumableSources: new Set(["urgiis"]),
  });

  // Stale saved-progress (urgiis carryover 126h, hollanderstores active marathon 65h)
  // beat stale cold starts (calton never, byot 150h), which beat fresh (row52 18h).
  expect(due).toEqual(["urgiis", "hollanderstores", "calton", "byot", "row52"]);

  // Once urgiis has started today and cleared its checkpoint with a failure,
  // resumableSources no longer grants saved-progress priority.
  const urgiisFailed = dayRow({
    source: "urgiis",
    attempts: 1,
    failedAttempts: 1,
    lastStartedAt: nowMs - RETRY_DELAY_MS - 60_000,
    lastCompletedAt: nowMs - RETRY_DELAY_MS,
    lastError: "HTTP 500 transient error",
  });

  const afterFailure = dueSources({
    days: [hollanderMarathon, urgiisFailed],
    enabledSources: ["row52", "calton", "byot", "hollanderstores", "urgiis"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
    resumableSources: new Set(["urgiis"]),
  });

  expect(afterFailure).toEqual(["hollanderstores", "calton", "byot", "urgiis", "row52"]);
});

test("failing stale sources keep RETRY_DELAY_MS backoff, retry past 3 failures, and respect the daily safety ceiling", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-23T10:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSourceDay["source"], number>([
    ["aero", hoursAgo(20)], // fresh cold
    ["byot", hoursAgo(90)], // stale cold
    ["ddauto", hoursAgo(200)], // very stale failing source
    ["pratt", hoursAgo(180)], // very stale failing source (past 3 failures)
    ["chaz", hoursAgo(160)], // very stale 429 cooldown loop
  ]);

  const ddautoInBackoff = dayRow({
    source: "ddauto",
    attempts: 1,
    failedAttempts: 1,
    lastStartedAt: nowMs - 60 * 60_000,
    lastCompletedAt: nowMs - 59 * 60_000,
    lastError: "HTTP 500",
  });

  const prattAtSafetyCap = dayRow({
    source: "pratt",
    attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
    failedAttempts: EXTERNAL_FAILURE_ALERT_THRESHOLD,
    lastStartedAt: nowMs - RETRY_DELAY_MS - 60_000,
    lastCompletedAt: nowMs - RETRY_DELAY_MS,
    lastError: "HTTP 500",
  });

  const chazCooldown = dayRow({
    source: "chaz",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 5,
    lastStartedAt: nowMs - 20 * 60_000,
    lastCompletedAt: nowMs - 19 * 60_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  // While ddauto is still inside its 2h backoff, it is excluded; pratt hit the daily ceiling;
  // chaz (429 cooldown loop) stays behind fresh untouched aero.
  expect(
    dueSources({
      days: [ddautoInBackoff, prattAtSafetyCap, chazCooldown],
      enabledSources: ["ddauto", "pratt", "chaz", "aero", "byot"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
    }),
  ).toEqual(["byot", "aero", "chaz"]);

  // Once ddauto's 2h backoff elapses, it retries behind healthy stale cold starts (byot)
  // and ahead of fresh sources (aero) and cooldown loops (chaz).
  const ddautoRetryReady = {
    ...ddautoInBackoff,
    lastStartedAt: nowMs - RETRY_DELAY_MS - 60_000,
    lastCompletedAt: nowMs - RETRY_DELAY_MS,
  };

  expect(
    dueSources({
      days: [ddautoRetryReady, prattAtSafetyCap, chazCooldown],
      enabledSources: ["ddauto", "pratt", "chaz", "aero", "byot"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
    }),
  ).toEqual(["byot", "ddauto", "aero", "chaz"]);
});

test("04:00Z start: large sources (including urg:aws) start immediately alongside small sources without waiting behind small queues", () => {
  const large = new Set<IngestionSourceDay["source"]>(["urgiis", "byot", "calton", "pyp"]);
  const startMs = Date.parse("2026-12-26T04:00:00Z");

  // Realistic 04:00Z ordering: 25 fresh small sources published early yesterday sit ahead
  // of fresh large sources published later yesterday in `due`.
  const freshSmallPrefix: IngestionSourceDay["source"][] = [
    "aero",
    "budget",
    "chesterfield",
    "harrys",
    "partsgalore",
    "tearapart",
    "rightway",
    "upullitwa",
    "central",
    "allied",
    "aplus",
    "army",
    "bigd",
    "alln1",
    "alsauto",
    "awap",
    "cfpickandpay",
    "chaz",
    "citymotors",
    "denton",
    "ewepullet",
    "beavers",
    "gopullit",
    "jacksused",
    "jandj",
  ];

  const batch = selectPassBatch({
    due: [...freshSmallPrefix, "calton", "pyp", "byot", "urgiis"],
    maxSources: 24,
    largeSources: large,
    days: [],
    nowMs: startMs,
  });

  expect(batch).toHaveLength(24);
  // Both k=2 large slots (`calton` + `pyp`) start immediately at 04:00Z alongside 22 small sources,
  // including `central` (2nd concurrent urg:aws source alongside `calton`)!
  expect(batch.filter((s) => large.has(s))).toEqual(["calton", "pyp"]);
  expect(batch).toContain("central");
  expect(batch).toContain("aero");
});

test("hasSavedCheckpointError distinguishes saved checkpoints from chunk-1 container deferrals and clearing failures", () => {
  expect(hasSavedCheckpointError(CHECKPOINT_RESUME_ERROR)).toBe(true);
  expect(hasSavedCheckpointError(formatCheckpointCooldownError(300_000))).toBe(true);
  expect(hasSavedCheckpointError(formatCheckpointCooldownError(300_000, "transient"))).toBe(true);
  expect(hasSavedCheckpointError(formatContainerUnavailableCooldownError(1))).toBe(false);
  expect(hasSavedCheckpointError("HTTP 500")).toBe(false);
  expect(hasSavedCheckpointError(null)).toBe(false);
  expect(STALE_AFTER_MS).toBe(36 * 60 * 60 * 1000);
});

test("stale (>36h) source with saved mid-crawl transient cooldown keeps priority 0 after its own cooldown without peer multiplication or suppression", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-24T08:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSourceDay["source"], number>([
    ["aero", hoursAgo(18)], // fresh untouched
    ["budget", hoursAgo(12)], // fresh untouched
    ["pullnsave", hoursAgo(20)], // fresh active checkpoint
    ["byot", hoursAgo(72)], // stale untouched
    ["calton", hoursAgo(96)], // stale with saved mid-crawl transient cooldown (e.g. 20s timeout / 503)
    ["central", hoursAgo(20)], // fresh peer in urg:aws with transient cooldown
    ["scotts", hoursAgo(20)], // fresh peer in urg:aws with expired refusal cooldown
    ["jimsimport", hoursAgo(20)], // fresh peer in urg:aws with expired refusal cooldown
  ]);

  const caltonTransient = dayRow({
    source: "calton",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 4,
    lastStartedAt: nowMs - 8 * 60_000,
    lastCompletedAt: nowMs - 5 * 60_000, // 5m own cooldown has JUST elapsed
    lastError: formatCheckpointCooldownError(300_000, "transient"),
  });

  // Cooling transient peer in urg:aws whose own 5m cooldown has NOT elapsed yet.
  const centralTransientStillCooling = dayRow({
    source: "central",
    attempts: 2,
    lastStartedAt: nowMs - 2 * 60_000,
    lastCompletedAt: nowMs - 60_000,
    lastError: formatCheckpointCooldownError(300_000, "transient"),
  });

  // Two urg:aws peers whose refusal cooldowns already elapsed hours ago (groupCount > 1).
  const scottsOldRefusal = dayRow({
    source: "scotts",
    attempts: 3,
    lastStartedAt: nowMs - 3 * 60 * 60_000,
    lastCompletedAt: nowMs - 3 * 60 * 60_000 + 10_000,
    lastError: formatCheckpointCooldownError(300_000, "refusal"),
  });

  const jimsOldRefusal = dayRow({
    source: "jimsimport",
    attempts: 3,
    lastStartedAt: nowMs - 2 * 60 * 60_000,
    lastCompletedAt: nowMs - 2 * 60 * 60_000 + 10_000,
    lastError: formatCheckpointCooldownError(300_000, "refusal"),
  });

  const pullnsaveFreshActive = dayRow({
    source: "pullnsave",
    attempts: 2,
    lastStartedAt: nowMs - 10 * 60_000,
    lastCompletedAt: nowMs - 3 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  // 1. Before calton's own 5m cooldown elapses, calton is NOT due yet.
  expect(
    dueSources({
      days: [
        caltonTransient,
        centralTransientStillCooling,
        scottsOldRefusal,
        jimsOldRefusal,
        pullnsaveFreshActive,
      ],
      enabledSources: [
        "aero",
        "budget",
        "pullnsave",
        "byot",
        "calton",
        "central",
        "scotts",
        "jimsimport",
      ],
      pausedSources: paused,
      nowMs: nowMs - 1,
      lastPublishedAt,
    }),
  ).not.toContain("calton");

  // 2. The instant calton's own 5m cooldown elapses (NOT multiplied by groupCount > 1!),
  // calton leads the entire queue at priority 0 ahead of stale cold starts and all fresh work.
  const due = dueSources({
    days: [
      caltonTransient,
      centralTransientStillCooling,
      scottsOldRefusal,
      jimsOldRefusal,
      pullnsaveFreshActive,
    ],
    enabledSources: [
      "aero",
      "budget",
      "pullnsave",
      "byot",
      "calton",
      "central",
      "scotts",
      "jimsimport",
    ],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  expect(due[0]).toBe("calton");
  expect(due.indexOf("calton")).toBeLessThan(due.indexOf("byot"));
  expect(due.indexOf("byot")).toBeLessThan(due.indexOf("pullnsave"));
  expect(due.indexOf("pullnsave")).toBeLessThan(due.indexOf("aero"));

  // 3. Two actively IN-FLIGHT peers in urg:aws block a 3rd urg:aws source (concurrency cap = 2).
  const aviationInFlight = dayRow({
    source: "aviation",
    attempts: 1,
    lastStartedAt: nowMs - 2 * 60_000,
    lastCompletedAt: null,
    lastError: null,
  });

  const centralInFlight = dayRow({
    source: "central",
    attempts: 1,
    lastStartedAt: nowMs - 2 * 60_000,
    lastCompletedAt: null,
    lastError: null,
  });

  expect(
    dueSources({
      days: [caltonTransient, aviationInFlight, centralInFlight],
      enabledSources: ["calton", "aviation", "central", "aero"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
    }),
  ).toEqual(["aero"]);
});

test("real 403/429 server refusals still back off with shared-origin storm escalation, while stale early refusals resume ahead of fresh work once full backoff elapses", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-23T14:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSourceDay["source"], number>([
    ["aero", hoursAgo(12)], // fresh untouched
    ["calton", hoursAgo(80)], // stale with early mid-crawl 403 refusal (600s)
    ["central", hoursAgo(18)], // fresh peer in urg:aws also hit 403/429 refusal
    ["chaz", hoursAgo(160)], // stale chronic 429 refusal loop (>= MARATHON_CHECKPOINT_ATTEMPTS)
  ]);

  const calton403 = dayRow({
    source: "calton",
    attempts: 3,
    lastStartedAt: nowMs - 15 * 60_000,
    lastCompletedAt: nowMs - 10 * 60_000, // 10m ago; base refusal cooldown is 10m, 2 peers => 20m!
    lastError: formatCheckpointCooldownError(600_000, "refusal"),
  });

  const central403 = dayRow({
    source: "central",
    attempts: 2,
    lastStartedAt: nowMs - 2 * 60 * 60_000,
    lastCompletedAt: nowMs - 2 * 60 * 60_000 + 10_000,
    lastError: formatCheckpointCooldownError(600_000, "refusal"),
  });

  const chazChronic = dayRow({
    source: "chaz",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 3,
    lastStartedAt: nowMs - 60 * 60_000,
    lastCompletedAt: nowMs - 59 * 60_000,
    lastError: formatCheckpointCooldownError(300_000, "refusal"),
  });

  // At +10m (half of 2x=20m shared-origin refusal backoff), calton MUST still back off
  // and urg:aws peers MUST still be held off!
  expect(
    dueSources({
      days: [calton403, central403, chazChronic],
      enabledSources: ["calton", "central", "aviation", "aero", "chaz"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
    }),
  ).toEqual(["aero", "chaz"]);

  // At +20m (full 2x shared-origin refusal backoff elapsed), calton (early stale refusal)
  // resumes AHEAD of fresh untouched aero (not trapped at priority 6/8 behind fresh work),
  // even though groupCount > 1! Chronic chaz stays behind aero.
  const afterFullBackoff = dueSources({
    days: [calton403, central403, chazChronic],
    enabledSources: ["calton", "central", "aviation", "aero", "chaz"],
    pausedSources: paused,
    nowMs: nowMs + 10 * 60_000,
    lastPublishedAt,
  });

  expect(afterFullBackoff.indexOf("calton")).toBeLessThan(afterFullBackoff.indexOf("aero"));
  expect(afterFullBackoff.indexOf("aero")).toBeLessThan(afterFullBackoff.indexOf("chaz"));
});

test("24-hour replay comparison: stale calton recovers and finishes while no small source waits longer than today", () => {
  type Source = IngestionSourceDay["source"];

  const DAY = "2026-12-24" as const;
  const startMs = Date.parse("2026-12-24T04:00:00Z");
  const endMs = Date.parse("2026-12-25T00:00:00Z");
  const tickMs = 5 * 60_000;

  const largeSources = new Set<Source>(["calton", "urgiis", "hollanderstores", "pyp", "row52"]);

  const smallSources: readonly Source[] = [
    "aero",
    "budget",
    "chesterfield",
    "harrys",
    "partsgalore",
    "tearapart",
    "rightway",
    "upullitwa",
    "aviation",
    "central",
    "scotts",
    "jimsimport",
    "joliet",
    "littleton",
  ];

  const enabledSources: readonly Source[] = [
    "calton",
    "urgiis",
    "hollanderstores",
    "pyp",
    "row52",
    ...smallSources,
  ];

  const hoursAgo = (hours: number) => startMs - hours * 3_600_000;

  const lastPublishedAt = new Map<Source, number>([
    ["calton", hoursAgo(96)], // stale (>36h)
    ["urgiis", hoursAgo(72)], // stale (>36h)
    ["hollanderstores", hoursAgo(48)], // stale (>36h)
    ["pyp", hoursAgo(20)],
    ["row52", hoursAgo(18)],
    ["aero", hoursAgo(18)],
    ["budget", hoursAgo(18)],
    ["chesterfield", hoursAgo(18)],
    ["harrys", hoursAgo(18)],
    ["partsgalore", hoursAgo(18)],
    ["tearapart", hoursAgo(18)],
    ["rightway", hoursAgo(18)],
    ["upullitwa", hoursAgo(18)],
    ["aviation", hoursAgo(18)],
    ["central", hoursAgo(18)],
    ["scotts", hoursAgo(18)],
    ["jimsimport", hoursAgo(18)],
    ["joliet", hoursAgo(18)],
    ["littleton", hoursAgo(18)],
  ]);

  interface Profile {
    readonly passesToPublish: number;
    readonly durationMs: number;
    readonly cooldownOnPass?: Readonly<
      Record<number, { readonly retryMs: number; readonly kind: "transient" | "refusal" }>
    >;
  }

  const profiles: Partial<Record<Source, Profile>> = {
    calton: {
      passesToPublish: 10,
      durationMs: 6 * 60_000,
      cooldownOnPass: {
        2: { retryMs: 300_000, kind: "transient" }, // 20s/30s timeout or 503
        5: { retryMs: 600_000, kind: "refusal" }, // mid-crawl 403
        7: { retryMs: 300_000, kind: "transient" },
      },
    },
    urgiis: { passesToPublish: 14, durationMs: 6 * 60_000 },
    hollanderstores: { passesToPublish: 8, durationMs: 6 * 60_000 },
    pyp: { passesToPublish: 6, durationMs: 6 * 60_000 },
    row52: { passesToPublish: 3, durationMs: 4 * 60_000 },
    aero: { passesToPublish: 1, durationMs: 60_000 },
    budget: { passesToPublish: 1, durationMs: 60_000 },
    chesterfield: { passesToPublish: 1, durationMs: 60_000 },
    harrys: { passesToPublish: 1, durationMs: 60_000 },
    partsgalore: { passesToPublish: 1, durationMs: 60_000 },
    tearapart: { passesToPublish: 1, durationMs: 60_000 },
    rightway: { passesToPublish: 1, durationMs: 60_000 },
    upullitwa: { passesToPublish: 1, durationMs: 60_000 },
    aviation: { passesToPublish: 1, durationMs: 90_000 },
    central: {
      passesToPublish: 2,
      durationMs: 90_000,
      cooldownOnPass: { 1: { retryMs: 300_000, kind: "transient" } },
    },
    scotts: {
      passesToPublish: 2,
      durationMs: 90_000,
      cooldownOnPass: { 1: { retryMs: 300_000, kind: "refusal" } },
    },
    jimsimport: { passesToPublish: 2, durationMs: 90_000 },
    joliet: {
      passesToPublish: 2,
      durationMs: 90_000,
      cooldownOnPass: { 1: { retryMs: 300_000, kind: "refusal" } },
    },
    littleton: {
      passesToPublish: 2,
      durationMs: 90_000,
      cooldownOnPass: { 1: { retryMs: 300_000, kind: "refusal" } },
    },
  };

  const profileOf = (source: Source): Profile => {
    const profile = profiles[source];

    if (!profile) throw new Error(`Missing replay profile for ${source}`);

    return profile;
  };

  // Simulates a full 24h day (04:00Z..23:55Z, 240 ticks).
  // "baseline" models pre-Option-1 behavior (all cooldowns formatted as refusal,
  // stale cooldowns dropped to priority 8 behind fresh work).
  // "option1" uses the live Option 1 scheduler directly.
  const simulate = (mode: "baseline" | "option1") => {
    const daysBySource = new Map<Source, IngestionSourceDay>();
    const progressBySource = new Map<Source, number>();
    const runningEndsAt = new Map<Source, number>();
    const firstStartAt = new Map<Source, number>();
    const publishedAt = new Map<Source, number>();

    const baselineDue = (days: readonly IngestionSourceDay[], nowMs: number) => {
      // Pre-Option-1 behavior: every cooldown was untagged (treated as refusal),
      // and any cooldown dropped straight to priority 6/8 even when stale.
      // Simulate by checking whether any stale source has a cooldown row and moving it
      // behind fresh work if we were on pre-Option-1.
      const withoutStaleOverride = dueSources({
        days,
        enabledSources,
        pausedSources: new Set(),
        nowMs,
        lastPublishedAt,
      });

      if (mode === "option1") return withoutStaleOverride;

      // Baseline: any source whose lastError is a cooldown dropped to priority 8
      // (after all non-cooldown work), regardless of staleness.
      const bySrc = new Map(days.map((d) => [d.source, d]));

      const nonCooldown = withoutStaleOverride.filter(
        (s) => !(bySrc.get(s)?.lastError?.startsWith("Pass cooldown saved;") ?? false),
      );

      const cooldown = withoutStaleOverride.filter(
        (s) => bySrc.get(s)?.lastError?.startsWith("Pass cooldown saved;") ?? false,
      );

      return [...nonCooldown, ...cooldown];
    };

    for (let nowMs = startMs; nowMs < endMs; nowMs += tickMs) {
      // Finish any in-flight passes that completed by nowMs.
      for (const [source, endsAt] of [...runningEndsAt.entries()]) {
        if (endsAt > nowMs) continue;
        runningEndsAt.delete(source);
        const row = daysBySource.get(source);

        if (!row) continue;
        const profile = profileOf(source);
        const passNum = (progressBySource.get(source) ?? 0) + 1;
        progressBySource.set(source, passNum);

        if (passNum >= profile.passesToPublish) {
          daysBySource.set(source, {
            ...row,
            published: true,
            lastCompletedAt: endsAt,
            lastError: null,
          });
          publishedAt.set(source, endsAt);
          continue;
        }

        const cooldown = profile.cooldownOnPass?.[passNum];

        const error = cooldown
          ? formatCheckpointCooldownError(
              cooldown.retryMs,
              mode === "baseline" ? "refusal" : cooldown.kind,
            )
          : CHECKPOINT_RESUME_ERROR;

        daysBySource.set(source, {
          ...row,
          lastCompletedAt: endsAt,
          lastError: error,
        });
      }

      const days = [...daysBySource.values()];
      const activeLarge = activeLargeSources({ days, largeSources, nowMs });
      const due = baselineDue(days, nowMs);

      const batch = selectPassBatch({
        due,
        maxSources: 24,
        largeSources,
        activeLargeCount: activeLarge.length,
        days,
        nowMs,
      });

      for (const source of batch) {
        const existing = daysBySource.get(source);
        const attempts = (existing?.attempts ?? 0) + 1;

        if (!firstStartAt.has(source)) firstStartAt.set(source, nowMs);

        daysBySource.set(source, {
          source,
          day: DAY,
          attempts,
          failedAttempts: existing?.failedAttempts ?? 0,
          published: false,
          validationRejected: false,
          lastStartedAt: nowMs,
          lastCompletedAt: null,
          lastRunId: `replay-${source}-${attempts}`,
          lastError: null,
        });
        runningEndsAt.set(source, nowMs + profileOf(source).durationMs);
      }
    }

    return { firstStartAt, publishedAt };
  };

  const baseline = simulate("baseline");
  const option1 = simulate("option1");

  // 1. Calton finishes significantly earlier under Option 1 than baseline.
  const caltonBaselinePub = baseline.publishedAt.get("calton");
  const caltonOption1Pub = option1.publishedAt.get("calton");
  expect(caltonOption1Pub).toBeDefined();
  expect(caltonBaselinePub).toBeDefined();
  expect(caltonOption1Pub ?? Infinity).toBeLessThan(caltonBaselinePub ?? 0);

  // 2. Every small source publishes; non-urg:aws small sources never wait longer,
  //    and urg:aws small peers sharing the 2-slot group with stale calton still finish
  //    within the first hour of the day.
  for (const source of smallSources) {
    const basePub = baseline.publishedAt.get(source);
    const optPub = option1.publishedAt.get(source);
    const baseStart = baseline.firstStartAt.get(source);
    const optStart = option1.firstStartAt.get(source);

    expect(optPub).toBeDefined();
    expect(basePub).toBeDefined();
    expect(optStart).toBeDefined();
    expect(baseStart).toBeDefined();

    if (sharedOriginGroup(source) === "urg:aws") {
      // Even with 403 refusal fallback from concurrency 2 -> 1 active on scotts/calton,
      // every urg:aws small source still publishes well within 90 minutes of 04:00Z.
      expect(optPub ?? Infinity).toBeLessThanOrEqual(startMs + 90 * 60_000);
    } else {
      expect(optStart ?? Infinity).toBeLessThanOrEqual(baseStart ?? 0);
      expect(optPub ?? Infinity).toBeLessThanOrEqual(basePub ?? 0);
    }
  }
});

test("sharedOriginGroup derives directly from the canonical shared-upstream-servers registry without putting urgiis in urg:aws", () => {
  const canonical = deriveSharedOriginGroupBySource();

  for (const source of IngestionSource.literals) {
    expect(sharedOriginGroup(source)).toBe(canonical.get(source) ?? null);
  }

  // Multi-tenant urgiis stays in urg:66.42.115.19 (shared with pratt via lambert)
  // rather than blocking urg:aws (aviation, calton, central, jimsimport, scotts)
  // for all 18 URG IIS yards because tilghmansautoparts.com is host-lane-only.
  expect(sharedOriginGroup("urgiis")).toBe("urg:66.42.115.19");
  expect(sharedOriginGroup("pratt")).toBe("urg:66.42.115.19");

  for (const awsSource of ["aviation", "calton", "central", "jimsimport", "scotts"] as const) {
    expect(sharedOriginGroup(awsSource)).toBe("urg:aws");
  }

  expect(sharedOriginGroup("chaz")).toBeNull();

  // Behavioral check: an in-flight urgiis run defers pratt (same 66.42.115.19 server)
  // but does NOT block standalone urg:aws sources.
  const urgiisInFlight = dayRow({
    source: "urgiis",
    lastStartedAt: T0,
    lastCompletedAt: null,
  });

  expect(
    dueSources({
      days: [urgiisInFlight],
      enabledSources: ["urgiis", "pratt", "aviation", "calton", "central", "jimsimport", "scotts"],
      pausedSources: new Set(),
      nowMs: T0 + 5 * 60_000,
    }),
  ).toEqual(["aviation", "calton", "central", "jimsimport", "scotts"]);
});

test("explicit POST /run for a 3rd large source holds instead of sharing a busy large container slot, then runs once a slot frees", () => {
  const large = new Set<IngestionSource>(["hollanderstores", "pyp", "row52"]);

  const hollanderInFlight = dayRow({
    source: "hollanderstores",
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastRunId: "cf-hollanderstores-2026-12-26-1-pool-large-1",
  });

  const pypInFlight = dayRow({
    source: "pyp",
    lastStartedAt: T0 + 60_000,
    lastCompletedAt: null,
    lastRunId: "cf-pyp-2026-12-26-2-pool-large-2",
  });

  const busyNow = T0 + 5 * 60_000;
  const busyDays = [hollanderInFlight, pypInFlight];

  const busySlots = activeLargeSlotNames({
    days: busyDays,
    largeSources: large,
    nowMs: busyNow,
    maxConcurrentLargeSources: 2,
  });

  expect([...busySlots].sort()).toEqual(["pool-large-1", "pool-large-2"]);

  // Explicit operator request for a 3rd large source while both slots are busy holds row52.
  const heldBatch = selectPassBatch({
    due: ["row52"],
    largeSources: large,
    explicitRequest: true,
    days: busyDays,
    nowMs: busyNow,
    maxConcurrentLargeSources: 2,
  });

  expect(heldBatch).toEqual([]);

  // Defense in depth: even if partitionPassExecutions receives a large container
  // source when all large slots are busy, it must NEVER double-book a busy slot.
  const directLanes = partitionPassExecutions({
    batch: ["row52", "aero"],
    isHttpSource: (source) => source === "aero",
    largeSources: large,
    busyLargeSlots: busySlots,
    maxConcurrentLargeSources: 2,
    containerConcurrency: 2,
    httpConcurrency: 6,
    days: busyDays,
  });

  expect(directLanes).toEqual([{ kind: "http", slotName: "http-0", sources: ["aero"] }]);

  // Once hollanderstores finishes and frees pool-large-1, row52 runs on pool-large-1.
  const freedDays = [
    dayRow({
      source: "hollanderstores",
      published: true,
      lastStartedAt: T0,
      lastCompletedAt: T0 + 8 * 60_000,
      lastRunId: "cf-hollanderstores-2026-12-26-1-pool-large-1",
    }),
    pypInFlight,
  ];

  const freedNow = T0 + 9 * 60_000;

  const freedBusySlots = activeLargeSlotNames({
    days: freedDays,
    largeSources: large,
    nowMs: freedNow,
    maxConcurrentLargeSources: 2,
  });

  expect([...freedBusySlots]).toEqual(["pool-large-2"]);

  const admittedBatch = selectPassBatch({
    due: ["row52"],
    largeSources: large,
    explicitRequest: true,
    days: freedDays,
    nowMs: freedNow,
    maxConcurrentLargeSources: 2,
  });

  expect(admittedBatch).toEqual(["row52"]);

  const admittedLanes = partitionPassExecutions({
    batch: admittedBatch,
    isHttpSource: () => false,
    largeSources: large,
    busyLargeSlots: freedBusySlots,
    maxConcurrentLargeSources: 2,
    containerConcurrency: 2,
    httpConcurrency: 6,
    days: freedDays,
  });

  expect(admittedLanes).toEqual([
    { kind: "container", slotName: "pool-large-1", sources: ["row52"] },
  ]);
});

test("marathon checkpoint large sources reserve 1 of 2 large slots so untouched/early large sources never starve them, while rotating marathons fairly", () => {
  const paused = new Set<string>();

  const large = new Set<IngestionSource>([
    "pullapart",
    "byot",
    "urgiis",
    "calton",
    "hollanderstores",
  ]);

  const nowMs = Date.parse("2026-12-26T12:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  // All sources fresh (<=36h), matching the live bug where urgiis (27 attempts) and
  // calton (11 attempts) sit in tier 8 while pullapart and byot sit in tier 4/5.
  const lastPublishedAt = new Map<IngestionSource, number>([
    ["pullapart", hoursAgo(20)],
    ["byot", hoursAgo(20)],
    ["urgiis", hoursAgo(20)],
    ["calton", hoursAgo(20)],
    ["hollanderstores", hoursAgo(20)],
    ["pratt", hoursAgo(20)],
    ["aero", hoursAgo(20)],
  ]);

  const urgiisMarathon = dayRow({
    source: "urgiis",
    attempts: 27,
    lastStartedAt: nowMs - 12 * 60_000,
    lastCompletedAt: nowMs - 5 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const caltonMarathon = dayRow({
    source: "calton",
    attempts: 11,
    lastStartedAt: nowMs - 12 * 60_000,
    lastCompletedAt: nowMs - 5 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const due = dueSources({
    days: [urgiisMarathon, caltonMarathon],
    enabledSources: ["pullapart", "byot", "urgiis", "calton", "aero"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  // Tie-break at identical lastCompletedAt prefers deeper checkpoint (urgiis 27 > calton 11).
  expect(due).toEqual(["pullapart", "byot", "aero", "urgiis", "calton"]);

  // 1. Both slots free: 1 slot goes to untouched/early large (pullapart) and 1 reserved
  //    slot goes to the waiting marathon checkpoint (urgiis), NOT pullapart + byot.
  const batchBothFree = selectPassBatch({
    due,
    maxSources: 24,
    largeSources: large,
    days: [urgiisMarathon, caltonMarathon],
    nowMs,
  });

  expect(batchBothFree.filter((s) => large.has(s))).toEqual(["pullapart", "urgiis"]);
  expect(batchBothFree).toContain("aero");

  // 2. Overlapping tick with 1 untouched/early large source (pullapart) ALREADY in flight:
  //    the remaining slot MUST go to the waiting marathon (urgiis), NOT a 2nd untouched source (byot).
  const pullapartInFlight = dayRow({
    source: "pullapart",
    attempts: 1,
    lastStartedAt: nowMs - 3 * 60_000,
    lastCompletedAt: null,
    lastRunId: "cf-pullapart-2026-12-26-1-pool-large-1",
    lastError: null,
  });

  const dueWhilePullapartActive = dueSources({
    days: [pullapartInFlight, urgiisMarathon, caltonMarathon],
    enabledSources: ["pullapart", "byot", "urgiis", "calton", "aero"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  const batchWhilePullapartActive = selectPassBatch({
    due: dueWhilePullapartActive,
    maxSources: 24,
    largeSources: large,
    days: [pullapartInFlight, urgiisMarathon, caltonMarathon],
    nowMs,
  });

  expect(batchWhilePullapartActive.filter((s) => large.has(s))).toEqual(["urgiis"]);

  // 3. Overlapping tick with 1 marathon large source (urgiis, attempt 28) ALREADY in flight:
  //    the remaining slot goes to untouched large (pullapart) so untouched sources never starve.
  const urgiisInFlight = dayRow({
    source: "urgiis",
    attempts: 28,
    lastStartedAt: nowMs - 3 * 60_000,
    lastCompletedAt: null,
    lastRunId: "cf-urgiis-2026-12-26-1-pool-large-1",
    lastError: null,
  });

  const dueWhileUrgiisActive = dueSources({
    days: [urgiisInFlight, caltonMarathon],
    enabledSources: ["pullapart", "byot", "urgiis", "calton", "aero"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  const batchWhileUrgiisActive = selectPassBatch({
    due: dueWhileUrgiisActive,
    maxSources: 24,
    largeSources: large,
    days: [urgiisInFlight, caltonMarathon],
    nowMs,
  });

  expect(batchWhileUrgiisActive.filter((s) => large.has(s))).toEqual(["pullapart"]);

  // 4. Round-robin fairness: after urgiis completes pass 28, calton (older lastCompletedAt)
  //    takes the reserved marathon slot next while pullapart keeps advancing on the other slot.
  const urgiisCompletedLater = dayRow({
    source: "urgiis",
    attempts: 28,
    lastStartedAt: nowMs - 3 * 60_000,
    lastCompletedAt: nowMs + 4 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const pullapartEarlyCheckpoint = dayRow({
    source: "pullapart",
    attempts: 2,
    lastStartedAt: nowMs - 3 * 60_000,
    lastCompletedAt: nowMs + 4 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  const nextTickMs = nowMs + 5 * 60_000;

  const dueNextTick = dueSources({
    days: [pullapartEarlyCheckpoint, urgiisCompletedLater, caltonMarathon],
    enabledSources: ["pullapart", "byot", "urgiis", "calton"],
    pausedSources: paused,
    nowMs: nextTickMs,
    lastPublishedAt,
  });

  expect(dueNextTick).toEqual(["pullapart", "byot", "calton", "urgiis"]);

  const batchNextTick = selectPassBatch({
    due: dueNextTick,
    maxSources: 24,
    largeSources: large,
    days: [pullapartEarlyCheckpoint, urgiisCompletedLater, caltonMarathon],
    nowMs: nextTickMs,
  });

  expect(batchNextTick.filter((s) => large.has(s))).toEqual(["pullapart", "calton"]);

  // 5. When no marathon checkpoint is due, untouched/early large sources still use both slots.
  const batchNoMarathon = selectPassBatch({
    due: ["pullapart", "byot", "hollanderstores"],
    maxSources: 24,
    largeSources: large,
    days: [],
    nowMs,
  });

  expect(batchNoMarathon).toEqual(["pullapart", "byot"]);

  // 6. When no untouched/early large source is due, marathons use both slots.
  const batchOnlyMarathons = selectPassBatch({
    due: ["urgiis", "calton"],
    maxSources: 24,
    largeSources: large,
    days: [urgiisMarathon, caltonMarathon],
    nowMs,
  });

  expect(batchOnlyMarathons).toEqual(["urgiis", "calton"]);

  // 7. Shared-origin fairness: small peer `pratt` (urg:66.42.115.19) due ahead of marathon
  //    `urgiis` does not steal `urgiis`'s reserved marathon slot; when `pratt` is already
  //    in flight, the unclaimable marathon does not waste the 2nd large slot.
  const dueWithPratt = dueSources({
    days: [urgiisMarathon],
    enabledSources: ["pratt", "pullapart", "byot", "urgiis"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  const batchWithPrattDue = selectPassBatch({
    due: dueWithPratt,
    maxSources: 24,
    largeSources: large,
    days: [urgiisMarathon],
    nowMs,
  });

  expect(batchWithPrattDue.filter((s) => large.has(s))).toEqual(["pullapart", "urgiis"]);
  expect(batchWithPrattDue).not.toContain("pratt");

  const prattInFlight = dayRow({
    source: "pratt",
    attempts: 1,
    lastStartedAt: nowMs - 2 * 60_000,
    lastCompletedAt: null,
    lastError: null,
  });

  const dueWithPrattInFlight = dueSources({
    days: [prattInFlight, urgiisMarathon],
    enabledSources: ["pratt", "pullapart", "byot", "urgiis"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  const batchWithPrattInFlight = selectPassBatch({
    due: dueWithPrattInFlight,
    maxSources: 24,
    largeSources: large,
    days: [prattInFlight, urgiisMarathon],
    nowMs,
  });

  expect(batchWithPrattInFlight.filter((s) => large.has(s))).toEqual(["pullapart", "byot"]);

  // 8. Chronic 429 refusal loops (>= 10 attempts) must NOT reserve a large slot.
  const chronicRefusal = dayRow({
    source: "calton",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS + 5,
    lastStartedAt: nowMs - 20 * 60_000,
    lastCompletedAt: nowMs - 15 * 60_000,
    lastError: formatCheckpointCooldownError(300_000, "refusal"),
  });

  const dueWithChronicRefusal = dueSources({
    days: [chronicRefusal],
    enabledSources: ["pullapart", "byot", "calton"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
  });

  const batchWithChronicRefusal = selectPassBatch({
    due: dueWithChronicRefusal,
    maxSources: 24,
    largeSources: large,
    days: [chronicRefusal],
    nowMs,
  });

  expect(batchWithChronicRefusal.filter((s) => large.has(s))).toEqual(["pullapart", "byot"]);
});

test("all 11 large sources multi-pass simulation: zero checkpoint starvation (>20m) and untouched sources keep advancing", () => {
  const ALL_11_LARGE_SOURCES: readonly IngestionSource[] = [
    "hollanderstores",
    "pyp",
    "row52",
    "pullapart",
    "urgiis",
    "autorecycler",
    "calton",
    "pullnsave",
    "wrenchapart",
    "byot",
    "weberbrothers",
  ];

  const largeSet = new Set<IngestionSource>(ALL_11_LARGE_SOURCES);
  const DAY = "2026-12-26" as const;
  const startMs = Date.parse("2026-12-26T12:00:00Z");
  const endMs = Date.parse("2026-12-26T23:55:00Z");
  const tickMs = 5 * 60_000;
  const passDurationMs = 7 * 60_000;
  const hoursAgo = (hours: number) => startMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSource, number>(
    ALL_11_LARGE_SOURCES.map((source) => [source, hoursAgo(20)]),
  );

  // Realistic mid-day snapshot matching tonight's failure:
  // urgiis (27 attempts, 2 passes remaining) and calton (11 attempts, 4 passes remaining)
  // are fresh marathon checkpoints while all 9 other large sources are untouched.
  const remainingPasses = new Map<IngestionSource, number>([
    ["urgiis", 2],
    ["calton", 4],
    ["pullapart", 5],
    ["byot", 8],
    ["hollanderstores", 8],
    ["pyp", 6],
    ["row52", 3],
    ["autorecycler", 5],
    ["pullnsave", 3],
    ["wrenchapart", 2],
    ["weberbrothers", 7],
  ]);

  const daysBySource = new Map<IngestionSource, IngestionSourceDay>([
    [
      "urgiis",
      {
        source: "urgiis",
        day: DAY,
        attempts: 27,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: startMs - 10 * 60_000,
        lastCompletedAt: startMs - 3 * 60_000,
        lastRunId: "init-urgiis-27",
        lastError: CHECKPOINT_RESUME_ERROR,
      },
    ],
    [
      "calton",
      {
        source: "calton",
        day: DAY,
        attempts: 11,
        failedAttempts: 0,
        published: false,
        validationRejected: false,
        lastStartedAt: startMs - 9 * 60_000,
        lastCompletedAt: startMs - 2 * 60_000,
        lastRunId: "init-calton-11",
        lastError: CHECKPOINT_RESUME_ERROR,
      },
    ],
  ]);

  const progressRemaining = new Map<IngestionSource, number>(
    ALL_11_LARGE_SOURCES.map((source) => [source, remainingPasses.get(source) ?? 1]),
  );

  const runningEndsAt = new Map<IngestionSource, number>();
  const finishedAt = new Map<IngestionSource, number>();
  const firstStartAt = new Map<IngestionSource, number>();
  const maxCheckpointWaitMs = new Map<IngestionSource, number>();

  for (let nowMs = startMs; nowMs <= endMs; nowMs += tickMs) {
    for (const [source, endsAt] of [...runningEndsAt.entries()]) {
      if (endsAt > nowMs) continue;
      runningEndsAt.delete(source);
      const row = daysBySource.get(source);

      if (!row) continue;

      const left = (progressRemaining.get(source) ?? 1) - 1;
      progressRemaining.set(source, left);

      if (left <= 0) {
        daysBySource.set(source, {
          ...row,
          published: true,
          lastCompletedAt: endsAt,
          lastError: null,
        });
        finishedAt.set(source, endsAt);
      } else {
        daysBySource.set(source, {
          ...row,
          lastCompletedAt: endsAt,
          lastError: CHECKPOINT_RESUME_ERROR,
        });
      }
    }

    const days = [...daysBySource.values()];
    const activeLarge = activeLargeSources({ days, largeSources: largeSet, nowMs });

    const due = dueSources({
      days,
      enabledSources: ALL_11_LARGE_SOURCES,
      pausedSources: new Set(),
      nowMs,
      lastPublishedAt,
    });

    const batch = selectPassBatch({
      due,
      maxSources: 24,
      largeSources: largeSet,
      activeLargeCount: activeLarge.length,
      days,
      nowMs,
    });

    for (const source of batch) {
      const existing = daysBySource.get(source);

      if (
        existing &&
        existing.lastError === CHECKPOINT_RESUME_ERROR &&
        existing.lastCompletedAt !== null
      ) {
        const waitMs = nowMs - Math.max(startMs, existing.lastCompletedAt);
        maxCheckpointWaitMs.set(source, Math.max(maxCheckpointWaitMs.get(source) ?? 0, waitMs));
      }

      if (!firstStartAt.has(source)) firstStartAt.set(source, nowMs);

      const attempts = (existing?.attempts ?? 0) + 1;

      daysBySource.set(source, {
        source,
        day: DAY,
        attempts,
        failedAttempts: existing?.failedAttempts ?? 0,
        published: false,
        validationRejected: false,
        lastStartedAt: nowMs,
        lastCompletedAt: null,
        lastRunId: `sim-${source}-${attempts}`,
        lastError: null,
      });
      runningEndsAt.set(source, nowMs + passDurationMs);
    }

    // Track wait time for any checkpointed large source that is still waiting while a large slot exists.
    if (runningEndsAt.size < MAX_CONCURRENT_LARGE_SOURCES || batch.length > 0) {
      for (const source of due) {
        if (batch.includes(source)) continue;
        const row = daysBySource.get(source);

        if (row && row.lastError === CHECKPOINT_RESUME_ERROR && row.lastCompletedAt !== null) {
          const waitMs = nowMs - Math.max(startMs, row.lastCompletedAt);
          maxCheckpointWaitMs.set(source, Math.max(maxCheckpointWaitMs.get(source) ?? 0, waitMs));
        }
      }
    }
  }

  // 1. All 11 large sources finish cleanly.
  for (const source of ALL_11_LARGE_SOURCES) {
    expect(finishedAt.get(source)).toBeDefined();
  }

  // 2. Every checkpointed large source (including urgiis at 27 attempts and calton at 11)
  //    gets a pass within <= 20 minutes (zero starvation).
  for (const [source, waitMs] of maxCheckpointWaitMs.entries()) {
    expect(waitMs).toBeLessThanOrEqual(20 * 60_000);
    expect(source.length).toBeGreaterThan(0);
  }

  // 3. Untouched large sources advance immediately on the other slot (first untouched starts at T0).
  expect(firstStartAt.get("hollanderstores")).toBe(startMs);
  expect(finishedAt.get("urgiis") ?? Infinity).toBeLessThanOrEqual(startMs + 30 * 60_000);
  expect(finishedAt.get("calton") ?? Infinity).toBeLessThanOrEqual(startMs + 60 * 60_000);
});

test("fresh large source with elapsed transient or early non-storm cooldown resumes at tier 4 while refusal storms and chronic refusal loops stay in tier 9", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-27T04:15:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const largeSources = new Set<IngestionSource>([
    "weberbrothers",
    "hollanderstores",
    "pyp",
    "row52",
    "calton",
    "urgiis",
    "pullnsave",
  ]);

  const lastPublishedAt = new Map<IngestionSource, number>([
    ["weberbrothers", hoursAgo(20)],
    ["hollanderstores", hoursAgo(20)],
    ["pyp", hoursAgo(20)],
    ["row52", hoursAgo(20)],
    ["calton", hoursAgo(20)],
    ["urgiis", hoursAgo(20)],
    ["pullnsave", hoursAgo(20)],
    ["central", hoursAgo(20)],
  ]);

  // 1. Fresh weberbrothers hits a 60s transient timeout on chunk 1.
  //    Before 60s elapses, it is not due; the instant 60s elapses, it resumes at tier 4
  //    ahead of untouched fresh large sources (pyp, row52), NOT trapped in tier 9 for 2h.
  const weberTransient = dayRow({
    source: "weberbrothers",
    attempts: 1,
    lastStartedAt: nowMs - 2 * 60_000,
    lastCompletedAt: nowMs - 60_000,
    lastError: formatCheckpointCooldownError(60_000, "transient"),
  });

  expect(
    dueSources({
      days: [weberTransient],
      enabledSources: ["pyp", "row52", "weberbrothers"],
      pausedSources: paused,
      nowMs: nowMs - 1,
      lastPublishedAt,
      largeSources,
    }),
  ).toEqual(["pyp", "row52"]);

  const dueAfterTransient = dueSources({
    days: [weberTransient],
    enabledSources: ["pyp", "row52", "weberbrothers"],
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
    largeSources,
  });

  expect(dueAfterTransient).toEqual(["weberbrothers", "pyp", "row52"]);

  // Transient cooldown on urg:aws peer calton must NOT trigger 2->1 refusal fallback.
  const caltonTransient = dayRow({
    source: "calton",
    attempts: 2,
    lastStartedAt: nowMs - 3 * 60_000,
    lastCompletedAt: nowMs - 60_000,
    lastError: formatCheckpointCooldownError(60_000, "transient"),
  });

  expect(sharedOriginConcurrencyLimit("urg:aws", [caltonTransient])).toBe(2);

  // 2. Early single-peer refusal on large source calton (attempts=2, 10m refusal elapsed):
  //    still drops urg:aws concurrency limit 2->1 while unresolved, still waits full 10m,
  //    and once elapsed resumes at tier 4 ahead of untouched large sources.
  const caltonEarlyRefusal = dayRow({
    source: "calton",
    attempts: 2,
    lastStartedAt: nowMs - 12 * 60_000,
    lastCompletedAt: nowMs - 10 * 60_000,
    lastError: formatCheckpointCooldownError(600_000, "refusal"),
  });

  expect(sharedOriginConcurrencyLimit("urg:aws", [caltonEarlyRefusal])).toBe(1);
  expect(
    dueSources({
      days: [caltonEarlyRefusal],
      enabledSources: ["pyp", "calton"],
      pausedSources: paused,
      nowMs: nowMs - 1,
      lastPublishedAt,
      largeSources,
    }),
  ).toEqual(["pyp"]);

  expect(
    dueSources({
      days: [caltonEarlyRefusal],
      enabledSources: ["pyp", "calton"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
      largeSources,
    }),
  ).toEqual(["calton", "pyp"]);

  // 3. Multi-peer refusal storm on urg:aws (calton + central both in refusal cooldown, groupCount=2)
  //    MUST stay in tier 9 behind untouched large sources even after 2x backoff elapses.
  const centralStormRefusal = dayRow({
    source: "central",
    attempts: 2,
    lastStartedAt: nowMs - 30 * 60_000,
    lastCompletedAt: nowMs - 25 * 60_000,
    lastError: formatCheckpointCooldownError(600_000, "refusal"),
  });

  const dueAfterStormBackoff = dueSources({
    days: [caltonEarlyRefusal, centralStormRefusal],
    enabledSources: ["pyp", "calton", "central"],
    pausedSources: paused,
    nowMs: nowMs + 10 * 60_000, // 20m past calton's completion (full 2x storm backoff)
    lastPublishedAt,
    largeSources,
  });

  expect(dueAfterStormBackoff).toEqual(["pyp", "central", "calton"]);

  // 4. Chronic refusal loop (attempts >= MARATHON_CHECKPOINT_ATTEMPTS) MUST stay in tier 9
  //    behind untouched large sources and behind marathon soft-deadline checkpoints.
  const urgiisChronicRefusal = dayRow({
    source: "urgiis",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS,
    lastStartedAt: nowMs - 15 * 60_000,
    lastCompletedAt: nowMs - 10 * 60_000,
    lastError: formatCheckpointCooldownError(300_000, "refusal"),
  });

  const pullnsaveMarathon = dayRow({
    source: "pullnsave",
    attempts: MARATHON_CHECKPOINT_ATTEMPTS,
    lastStartedAt: nowMs - 10 * 60_000,
    lastCompletedAt: nowMs - 3 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  expect(
    dueSources({
      days: [urgiisChronicRefusal, pullnsaveMarathon],
      enabledSources: ["urgiis", "pullnsave", "pyp"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
      largeSources,
    }),
  ).toEqual(["pyp", "pullnsave", "urgiis"]);
});

test("classifyIngestionFailure distinguishes our internal infra failures from wrapped upstream 403/429/500/parse errors", () => {
  // 1. Checkpoint resumes
  expect(classifyIngestionFailure(CHECKPOINT_RESUME_ERROR)).toEqual({ kind: "checkpoint" });
  expect(classifyIngestionFailure(formatCheckpointCooldownError(300_000, "refusal"))).toEqual({
    kind: "checkpoint",
  });
  expect(classifyIngestionFailure(formatContainerUnavailableCooldownError(1))).toEqual({
    kind: "checkpoint",
  });

  // 2. Our internal failures: chunk deadline, container/HTTP worker, storage (R2/S3), database (SQL/Postgres/Hyperdrive)
  const internalCases: ReadonlyArray<
    readonly [string, "chunk_deadline" | "runner" | "storage" | "database"]
  > = [
    ["Three-minute chunk deadline exceeded", "chunk_deadline"],
    ["90-second chunk deadline exceeded; retain the prior checkpoint", "chunk_deadline"],
    ["Pass soft deadline reached before terminal chunk.", "chunk_deadline"],
    [
      "Crawl deadline exceeded without an HTTP 429; retain the last validated checkpoint",
      "chunk_deadline",
    ],
    [
      'Container returned HTTP 500: {"error":"Three-minute chunk limit exceeded; no advanced checkpoint returned"}',
      "chunk_deadline",
    ],
    [
      'HTTP worker (cf-placement=local-IAD) returned HTTP 500: {"error":"Three-minute chunk budget exceeded; retain the previous checkpoint"}',
      "chunk_deadline",
    ],
    ["Container returned HTTP 502: Bad Gateway", "runner"],
    ["Container returned HTTP 503.", "runner"],
    ["Container returned HTTP 500.", "runner"],
    [
      "HTTP worker (cf-placement=local-IAD) returned HTTP 500: <!DOCTYPE html><title>500 Internal Server Error</title>",
      "runner",
    ],
    ["Container returned HTTP 500: Error 1101 Worker threw exception", "runner"],
    [
      "Container returned HTTP 503: Ingestion container request failed: NoContainerInstanceError: No container instance available",
      "runner",
    ],
    ["Container returned HTTP 504: Gateway Timeout", "runner"],
    [
      "HTTP worker (cf-placement=local-IAD, cf-ray=abc) returned HTTP 503: Ingestion HTTP runner Worker failed: TimeoutError",
      "runner",
    ],
    ["Container chunk request failed: fetch failed", "runner"],
    ["Durable Object reset because its code was updated.", "runner"],
    ["Worker exceeded CPU time limit", "runner"],
    [formatInternalRetryError("Container returned HTTP 503.", 2), "runner"],
    ["Failed to read progress checkpoint for pyp (2026-12-22) from R2: timeout", "storage"],
    ["Failed to write streamed census part to R2: Simulated R2 put failure", "storage"],
    ["Failed to store engine part engine-parts/2026-12-22/joliet/run-1/p0 in R2: 503", "storage"],
    ["PUT https://worker.example/internal/run/auto-1/storage/parts/p0.json (503)", "storage"],
    [
      "Autonomous R2 storage proxy PUT https://worker.example/internal/run/auto-1/storage/parts/p0.json (503)",
      "storage",
    ],
    ["SqlError: connection terminated unexpectedly", "database"],
    ["Simulated transient Hyperdrive timeout", "database"],
    ["Failed to connect to Postgres for joliet prior snapshot: ECONNREFUSED", "database"],
    ["LockTimeoutError: canceling statement due to lock timeout (SQLSTATE 55P03)", "database"],
    ["PostgresError: SQLSTATE 08006 connection failure", "database"],
  ];

  for (const [message, expectedReason] of internalCases) {
    expect(classifyIngestionFailure(message)).toEqual({
      kind: "internal",
      reason: expectedReason,
    });
    expect(isInternalIngestionError(message)).toBe(true);
    expect(countsAsExternalFailure(message)).toBe(false);
  }

  // 3. Upstream 403 / 429 refusals (checked BEFORE internal patterns, including
  //    mixed strings, S3 bucket listing 403s, and truncated JSON 500 envelopes)
  const refusalCases: readonly string[] = [
    'Container returned HTTP 500: {"error":"Expected owned complete HTTP 200 HTML; received HTTP 403"}',
    'HTTP worker (cf-placement=local-IAD) returned HTTP 500: {"error":"HTTP 429 Too Many Requests"}',
    'Container returned HTTP 500: {"error":"HTTP 403 mid-crawl rate limit (server=nginx, x-urg-storage=LOCAL-GP3, x-amzn-errortype=AccessDeniedException, snippet=\\"403 Forbidden\\")"}',
    `Container returned HTTP 500: {"error":"Expected HTTP 200, received HTTP 403 ${"x".repeat(720)}`,
    "yard A: HTTP 403; yard B: chunk deadline",
    "HTTP 403 from S3 bucket listing",
    "Scotts https://hondapartsused.com/used-parts: Expected complete HTTP200 text/html, received 403.",
    "Upstream yard returned status=429",
  ];

  for (const message of refusalCases) {
    expect(classifyIngestionFailure(message)).toEqual({ kind: "external_refusal" });
    expect(isExternalRefusalError(message)).toBe(true);
    expect(isInternalIngestionError(message)).toBe(false);
    expect(countsAsExternalFailure(message)).toBe(true);
  }

  // 4. Other external / non-our failures (including adversarial strings that must NOT
  //    false-positive as internal chunk deadlines, storage, or database errors)
  const externalCases: readonly string[] = [
    'Container returned HTTP 500: {"error":"Upstream site returned HTTP 503 Service Unavailable"}',
    'HTTP worker (cf-placement=local-IAD) returned HTTP 500: {"error":"Validation mismatch: expected 200 rows"}',
    'Container returned HTTP 500: {"error":"HTML parse error on inventory table"}',
    'Container returned HTTP 500: {"error":"closing make graph drift"}',
    'Container returned HTTP 500: {"error":"boom"}',
    `Container returned HTTP 500: {"error":"Upstream validation failure ${"y".repeat(720)}`,
    "Invalid Wrench-A-Part cursor or chunk limit; use a nonnegative safe afterLocationId and a positive safe maxPages",
    "Invalid Washington U-Pull-It cursor or chunk limit; use a chunk limit from 1 to 3200",
    "Expected 53300 vehicles, observed 1200",
    "Stock 57014 parse failed on vehicle table",
    "Yard ZIP 08006 returned empty page",
    "Yard page returned: database connection failed",
    "Pass hard deadline reached; attempt aborted to prevent overlap.",
    "Non-retryable SQL error (UniqueViolation): SqlError: duplicate key value violates unique constraint",
    "SqlError: SqlSyntaxError near FROM",
    formatInternalRetryCapExceededError("Container returned HTTP 503: NoContainerInstanceError"),
    "Expected HTTP 200 at https://s3.amazonaws.com/yard-feed/cars.json, received HTTP 500",
    "403 vehicles found (below minimum 500)",
  ];

  for (const message of externalCases) {
    expect(classifyIngestionFailure(message)).toEqual({ kind: "external" });
    expect(isInternalIngestionError(message)).toBe(false);
    expect(isExternalRefusalError(message)).toBe(false);
    expect(countsAsExternalFailure(message)).toBe(true);
  }
});

test("retryDelayMsForDay and dueSources space external failures >=2h, escalate 403/429 beyond 2h, and resume internal failures within minutes", () => {
  const paused = new Set<string>();

  // 1. Escalating bounded backoff for 403/429 refusals: 4h -> 8h -> 12h (capped).
  expect(refusalRetryDelayMs(1)).toBe(REFUSAL_RETRY_BASE_DELAY_MS);
  expect(refusalRetryDelayMs(2)).toBe(8 * 60 * 60 * 1000);
  expect(refusalRetryDelayMs(3)).toBe(REFUSAL_RETRY_MAX_DELAY_MS);
  expect(refusalRetryDelayMs(5)).toBe(REFUSAL_RETRY_MAX_DELAY_MS);

  const refusal1 = dayRow({
    source: "aero",
    attempts: 1,
    failedAttempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: 'Container returned HTTP 500: {"error":"received HTTP 403"}',
  });

  expect(retryDelayMsForDay(refusal1)).toBe(REFUSAL_RETRY_BASE_DELAY_MS);
  expect(
    dueSources({
      days: [refusal1],
      enabledSources: ["aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + RETRY_DELAY_MS,
    }),
  ).toEqual([]);
  expect(
    dueSources({
      days: [refusal1],
      enabledSources: ["aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + REFUSAL_RETRY_BASE_DELAY_MS,
    }),
  ).toEqual(["aero"]);

  // 2. 4th external refusal still retries after capped 12h delay (no daily 3-try cap).
  const refusal4 = { ...refusal1, attempts: 4, failedAttempts: 4 };
  expect(retryDelayMsForDay(refusal4)).toBe(REFUSAL_RETRY_MAX_DELAY_MS);
  expect(
    dueSources({
      days: [refusal4],
      enabledSources: ["aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + REFUSAL_RETRY_MAX_DELAY_MS,
    }),
  ).toEqual(["aero"]);

  // 3. Internal failures resume within INTERNAL_RETRY_DELAY_MS (2m), NOT 2h.
  const internalFail = dayRow({
    source: "army",
    attempts: 5,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: "Container returned HTTP 503: Ingestion container Durable Object failed",
  });

  expect(retryDelayMsForDay(internalFail)).toBe(INTERNAL_RETRY_DELAY_MS);
  expect(
    dueSources({
      days: [internalFail],
      enabledSources: ["army"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + INTERNAL_RETRY_DELAY_MS - 1,
    }),
  ).toEqual([]);
  expect(
    dueSources({
      days: [internalFail],
      enabledSources: ["army"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + INTERNAL_RETRY_DELAY_MS,
    }),
  ).toEqual(["army"]);
  expect(
    nextRetryAt({
      days: [internalFail],
      enabledSources: ["army"],
      pausedSources: paused,
    }),
  ).toBe(T0 + 10_000 + INTERNAL_RETRY_DELAY_MS);
});

test("repeated internal retries back off progressively, demote hung large sources out of priority 0, and preserve explicit supplier cooldowns > 1h", () => {
  const paused = new Set<string>();
  const baseErr = "Container returned HTTP 503: NoContainerInstanceError";

  // 1. Progressive backoff: 2m -> 5m -> 15m -> 30m, then 2h after cap exceeded.
  for (const [idx, expectedDelay] of INTERNAL_RETRY_BACKOFF_MS.entries()) {
    const retry = idx + 1;
    const formatted = formatInternalRetryError(baseErr, retry);
    expect(parseConsecutiveInternalRetries(formatted)).toBe(retry);
    expect(internalRetryDelayMs(retry)).toBe(expectedDelay);

    const row = dayRow({
      source: "army",
      attempts: retry,
      failedAttempts: 0,
      lastStartedAt: T0,
      lastCompletedAt: T0 + 10_000,
      lastError: formatted,
    });

    expect(retryDelayMsForDay(row)).toBe(expectedDelay);
  }

  const escalated = formatInternalRetryCapExceededError(baseErr);
  expect(parseConsecutiveInternalRetries(escalated)).toBe(MAX_CONSECUTIVE_INTERNAL_RETRIES);
  expect(
    retryDelayMsForDay(
      dayRow({
        source: "army",
        attempts: 5,
        failedAttempts: 1,
        lastStartedAt: T0,
        lastCompletedAt: T0 + 10_000,
        lastError: escalated,
      }),
    ),
  ).toBe(RETRY_DELAY_MS);

  // 2. Large-slot fairness: a stale large source on its 2nd consecutive internal retry
  //    demotes OUT of priority 0 below both stale untouched and fresh untouched large sources.
  const large = new Set<IngestionSource>(["urgiis", "pullnsave", "calton"]);

  const lastPublishedAt = new Map<IngestionSource, number>([
    ["urgiis", T0 - 96 * 60 * 60_000],
    ["calton", T0 - 72 * 60 * 60_000],
    ["pullnsave", T0 - 12 * 60 * 60_000],
  ]);

  const hungLarge = dayRow({
    source: "urgiis",
    attempts: 2,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatInternalRetryError("Three-minute chunk deadline exceeded", 2),
  });

  const due = dueSources({
    days: [hungLarge],
    enabledSources: ["urgiis", "calton", "pullnsave"],
    pausedSources: paused,
    nowMs: T0 + 10_000 + INTERNAL_RETRY_BACKOFF_MS[1],
    lastPublishedAt,
    largeSources: large,
  });

  // Untouched stale (calton) and untouched fresh (pullnsave) both run BEFORE hung urgiis,
  // taking both large slots so the hung source never starves healthy large sources.
  expect(due).toEqual(["calton", "pullnsave", "urgiis"]);
  expect(selectPassBatch({ due, maxSources: 6, largeSources: large })).toEqual([
    "calton",
    "pullnsave",
  ]);

  // 3. Explicit supplier cooldowns > 1h (e.g. 6h) are preserved verbatim (never truncated to 60m).
  const sixHoursMs = 6 * 60 * 60 * 1000;

  const sixHourRow = dayRow({
    source: "aero",
    attempts: 1,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(sixHoursMs),
  });

  expect(retryDelayMsForDay(sixHourRow)).toBe(sixHoursMs);
  expect(retryDelayMsForDay(sixHourRow, 4)).toBe(sixHoursMs);
  expect(
    dueSources({
      days: [sixHourRow],
      enabledSources: ["aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + MAX_CHECKPOINT_COOLDOWN_MS,
    }),
  ).toEqual([]);
  expect(
    dueSources({
      days: [sixHourRow],
      enabledSources: ["aero"],
      pausedSources: paused,
      nowMs: T0 + 10_000 + sixHoursMs,
    }),
  ).toEqual(["aero"]);
});

test("dueSources with republish: true immediately restarts unpublished failed, refusal-backed-off, and validationRejected sources while respecting pause, in-flight, shared-origin, holdOpen, and attempt-cap guards", () => {
  const externalBackoff = dayRow({
    source: "fenix",
    attempts: 1,
    failedAttempts: 1,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: 'Container returned HTTP 500: {"error":"footer provenance mismatch"}',
  });

  const refusalBackoff = dayRow({
    source: "rightway",
    attempts: 1,
    failedAttempts: 1,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: 'Container returned HTTP 500: {"error":"Expected HTTP 200, received HTTP 403"}',
  });

  const validationRejected = dayRow({
    source: "hollanderstores",
    attempts: 2,
    failedAttempts: 2,
    published: false,
    validationRejected: true,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: "Source census is below its absolute or previous accepted count floor.",
  });

  const activeInFlight = dayRow({
    source: "aero",
    attempts: 1,
    failedAttempts: 0,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastError: null,
  });

  const explicitHoldOpen = dayRow({
    source: "army",
    attempts: 1,
    failedAttempts: 0,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastError:
      "Supplier requested a cooldown of 60000 ms. Reconcile the original attempt before resuming.",
  });

  const exhausted = dayRow({
    source: "budget",
    attempts: MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
    failedAttempts: 5,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: "HTTP 500",
  });

  const sharedGroupActivePeer = dayRow({
    source: "vinplus",
    attempts: 1,
    failedAttempts: 0,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastError: null,
  });

  const sharedGroupFailedPeer = dayRow({
    source: "joliet",
    attempts: 1,
    failedAttempts: 1,
    published: false,
    validationRejected: false,
    lastStartedAt: T0 - 60_000,
    lastCompletedAt: T0 - 50_000,
    lastError: "HTTP 500",
  });

  const days = [
    externalBackoff,
    refusalBackoff,
    validationRejected,
    activeInFlight,
    explicitHoldOpen,
    exhausted,
    sharedGroupActivePeer,
    sharedGroupFailedPeer,
  ];

  const shortlyAfterFailure = T0 + 60_000;

  // Normal cron (republish: false): every failed/backed-off/rejected/in-flight/exhausted row stays skipped
  // throughout its 2h external / 4h refusal backoff (and validationRejected stays skipped indefinitely).
  expect(
    dueSources({
      days,
      enabledSources: ["fenix", "rightway", "hollanderstores", "aero", "army", "budget", "joliet"],
      pausedSources: new Set(),
      nowMs: shortlyAfterFailure,
      republish: false,
    }),
  ).toEqual([]);

  expect(
    dueSources({
      days: [externalBackoff, refusalBackoff, validationRejected],
      enabledSources: ["fenix", "rightway", "hollanderstores"],
      pausedSources: new Set(),
      nowMs: T0 + 10_000 + RETRY_DELAY_MS - 1,
      republish: false,
    }),
  ).toEqual([]);

  expect(
    dueSources({
      days: [externalBackoff, refusalBackoff, validationRejected],
      enabledSources: ["fenix", "rightway", "hollanderstores"],
      pausedSources: new Set(),
      nowMs: T0 + 10_000 + REFUSAL_RETRY_BASE_DELAY_MS - 1,
      republish: false,
    }),
  ).toEqual(["fenix"]);

  expect(
    dueSources({
      days: [externalBackoff, refusalBackoff, validationRejected],
      enabledSources: ["fenix", "rightway", "hollanderstores"],
      pausedSources: new Set(),
      nowMs: T0 + 10_000 + REFUSAL_RETRY_BASE_DELAY_MS,
      republish: false,
    }),
  ).toEqual(["fenix", "rightway"]);

  // Operator republish: true immediately selects unpublished external-backoff, refusal-backoff,
  // and validationRejected sources, while still skipping paused, actively in-flight, holdOpen,
  // exhausted (attempts >= 96), and shared-origin-concurrency-blocked sources.
  expect(
    [
      ...dueSources({
        days,
        enabledSources: [
          "fenix",
          "rightway",
          "hollanderstores",
          "aero",
          "army",
          "budget",
          "joliet",
        ],
        pausedSources: new Set(["rightway"]),
        nowMs: shortlyAfterFailure,
        republish: true,
      }),
    ].sort(),
  ).toEqual(["fenix", "hollanderstores"]);

  // Unpaused refusal-backed-off source is immediately selected on republish: true (well before 4h).
  expect(
    dueSources({
      days,
      enabledSources: ["rightway"],
      pausedSources: new Set(),
      nowMs: shortlyAfterFailure,
      republish: true,
    }),
  ).toEqual(["rightway"]);

  // Once the shared-origin peer finishes, republish: true selects the failed peer immediately too.
  expect(
    dueSources({
      days: [
        { ...sharedGroupActivePeer, lastCompletedAt: T0 + 30_000, published: true },
        sharedGroupFailedPeer,
      ],
      enabledSources: ["joliet"],
      pausedSources: new Set(),
      nowMs: shortlyAfterFailure,
      republish: true,
    }),
  ).toEqual(["joliet"]);

  // Once an unpublished active pass goes stale (>= STALE_IN_FLIGHT_TAKEOVER_MS), republish: true can take it over.
  expect(
    dueSources({
      days: [activeInFlight],
      enabledSources: ["aero"],
      pausedSources: new Set(),
      nowMs: T0 + STALE_IN_FLIGHT_TAKEOVER_MS,
      republish: true,
    }),
  ).toEqual(["aero"]);

  // Shared-origin peer in saved refusal cooldown (cooldownBlockedGroups) keeps republish: true blocked.
  const sharedGroupRefusalCooldownPeer = dayRow({
    source: "vinplus",
    attempts: 2,
    failedAttempts: 0,
    published: false,
    validationRejected: false,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 10_000,
    lastError: formatCheckpointCooldownError(300_000, "refusal"),
  });

  expect(
    dueSources({
      days: [sharedGroupRefusalCooldownPeer, sharedGroupFailedPeer],
      enabledSources: ["joliet"],
      pausedSources: new Set(),
      nowMs: shortlyAfterFailure,
      republish: true,
    }),
  ).toEqual([]);

  // Attempts >= MAX_CHECKPOINT_ATTEMPTS_PER_DAY (96) stays blocked on republish: true even when published: true.
  expect(
    dueSources({
      days: [{ ...exhausted, published: true, lastError: null }],
      enabledSources: ["budget"],
      pausedSources: new Set(),
      nowMs: shortlyAfterFailure,
      republish: true,
    }),
  ).toEqual([]);
});
