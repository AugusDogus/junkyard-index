import { deriveSharedOriginGroupBySource } from "@junkyard-index/inventory/shared-upstream-servers";
import { activeIngestionSources, IngestionSource } from "@junkyard-index/inventory/source";
import { expect, test } from "bun:test";
import type { IngestionSourceDay } from "./contracts.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  CONTAINER_UNAVAILABLE_COOLDOWN_MS,
  dueSources,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
  formatStorageUnavailableCooldownError,
  hasActiveLargeSource,
  hasSavedCheckpointError,
  IN_FLIGHT_CONFLICT_WINDOW_MS,
  isCheckpointResumeError,
  LARGE_IN_FLIGHT_WINDOW_MS,
  MARATHON_CHECKPOINT_ATTEMPTS,
  MAX_ATTEMPTS_PER_DAY,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  MAX_CHECKPOINT_COOLDOWN_MS,
  nextRetryAt,
  NON_LARGE_RESERVE_INTERVAL_MS,
  parseContainerUnavailableDeferrals,
  parseEnabledSources,
  parseStorageUnavailableDeferrals,
  partitionPassExecutions,
  partitionPassLanes,
  passComplete,
  RETRY_DELAY_MS,
  selectPassBatch,
  selectPassSources,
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

test("an empty or entirely paused wave cannot complete an ingestion pass", () => {
  const params = { days: [], pausedSources: new Set(["army"]) };
  expect(passComplete({ ...params, enabledSources: [] })).toBe(false);
  expect(passComplete({ ...params, enabledSources: ["army"] })).toBe(false);
  expect(parseEnabledSources("upullitne,brandywine")).toEqual([]);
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
    attempts: MAX_ATTEMPTS_PER_DAY,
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

test("selectPassBatch isolates a large source when it leads the queue without letting lower-priority large sources preempt active checkpoints", () => {
  const large = new Set(["pyp", "hollanderstores"] as const);

  expect(
    selectPassBatch({
      due: ["pyp", "central", "budget"],
      maxSources: 8,
      largeSources: large,
    }),
  ).toEqual(["pyp"]);

  expect(
    selectPassBatch({
      due: ["central", "pyp", "budget", "hollanderstores", "aero"],
      maxSources: 3,
      largeSources: large,
    }),
  ).toEqual(["central", "budget", "aero"]);

  expect(
    selectPassBatch({
      due: ["central", "pyp"],
      maxSources: 8,
      largeSources: large,
      explicitRequest: true,
    }),
  ).toEqual(["central", "pyp"]);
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

test("partitionPassLanes serializes shared-origin sources in the same lane while keeping unrelated sources parallel", () => {
  const lanes = partitionPassLanes(
    ["pickers", "joliet", "aero", "uwrench", "calton", "scotts", "budget"],
    2,
  );

  expect(lanes).toHaveLength(2);
  const pickersLane = lanes.findIndex((lane) => lane.includes("pickers"));
  expect(lanes[pickersLane]).toContain("joliet");
  expect(lanes[pickersLane]).toContain("uwrench");

  const caltonLane = lanes.findIndex((lane) => lane.includes("calton"));
  expect(lanes[caltonLane]).toContain("scotts");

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
  ).toEqual(["pullnsave"]);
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
  expect(selectPassBatch({ due, maxSources: 12, largeSources: large })).toEqual(["pullnsave"]);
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

  // Once failedAttempts reaches MAX_ATTEMPTS_PER_DAY (3), it is exhausted.
  const exhaustedByFailures = {
    ...firstFailureAfterCheckpoints,
    attempts: 15,
    failedAttempts: MAX_ATTEMPTS_PER_DAY,
  };

  expect(
    dueSources({
      days: [exhaustedByFailures],
      enabledSources: ["northwest"],
      pausedSources: paused,
      nowMs: T0 + 24 * 60 * 60_000,
    }),
  ).toEqual([]);
  expect(
    passComplete({
      days: [exhaustedByFailures],
      enabledSources: ["northwest"],
      pausedSources: paused,
    }),
  ).toBe(true);

  // Reaching MAX_CHECKPOINT_ATTEMPTS_PER_DAY still caps retries even with failedAttempts < 3.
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

test("overlapping cron ticks yield while a large source is in flight so the shared 128 MiB Worker isolate does not OOM", () => {
  const large = new Set(["calton", "byot", "weberbrothers"] as const);

  const caltonInFlight = dayRow({
    source: "calton",
    attempts: 10,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastError: null,
  });

  const smallInFlight = dayRow({
    source: "aero",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: null,
    lastError: null,
  });

  // Active large source blocks overlapping cron batches within LARGE_IN_FLIGHT_WINDOW_MS.
  expect(
    hasActiveLargeSource({
      days: [caltonInFlight],
      largeSources: large,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toBe(true);

  expect(
    selectPassBatch({
      due: ["chesterfield", "pratt", "byot", "weberbrothers"],
      maxSources: 12,
      largeSources: large,
      activeLargeInFlight: true,
    }),
  ).toEqual([]);

  // Explicit operator requests are still allowed.
  expect(
    selectPassBatch({
      due: ["chesterfield"],
      maxSources: 12,
      largeSources: large,
      explicitRequest: true,
      activeLargeInFlight: true,
    }),
  ).toEqual(["chesterfield"]);

  // Non-large in-flight sources do not block overlapping ticks.
  expect(
    hasActiveLargeSource({
      days: [smallInFlight],
      largeSources: large,
      nowMs: T0 + 5 * 60_000,
    }),
  ).toBe(false);

  // Completed large sources or expired windows do not wedge the scheduler.
  expect(
    hasActiveLargeSource({
      days: [{ ...caltonInFlight, lastCompletedAt: T0 + 7 * 60_000 }],
      largeSources: large,
      nowMs: T0 + 7 * 60_000 + 1_000,
    }),
  ).toBe(false);

  expect(
    hasActiveLargeSource({
      days: [caltonInFlight],
      largeSources: large,
      nowMs: T0 + LARGE_IN_FLIGHT_WINDOW_MS,
    }),
  ).toBe(false);
});

test("all five URG AWS ALB sources share one urg:aws group so containers never hit the balancer concurrently", () => {
  const paused = new Set<string>();
  const urgAwsSources = ["aviation", "calton", "central", "jimsimport", "scotts"] as const;

  // selectPassBatch allows at most one URG AWS ALB source per tick even when all are due.
  expect(
    selectPassBatch({
      due: [...urgAwsSources, "aero"],
      maxSources: 12,
      largeSources: new Set(["calton"]),
    }),
  ).toEqual(["aviation", "aero"]);

  // partitionPassLanes keeps all five in the same lane even on explicit operator batches.
  const lanes = partitionPassLanes([...urgAwsSources, "aero"], 4);
  const urgLane = lanes.findIndex((lane) => lane.includes("aviation"));
  expect(urgLane).toBeGreaterThanOrEqual(0);

  for (const source of urgAwsSources) {
    expect(lanes[urgLane]).toContain(source);
  }

  // While central is in flight or in cooldown, aviation/scotts/calton/jimsimport all wait.
  const centralInFlight = dayRow({
    source: "central",
    attempts: 1,
    lastStartedAt: T0,
    lastCompletedAt: null,
  });

  expect(
    dueSources({
      days: [centralInFlight],
      enabledSources: [...urgAwsSources, "aero"],
      pausedSources: paused,
      nowMs: T0 + 2 * 60_000,
    }),
  ).toEqual(["aero"]);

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

test("storage-unavailable deferrals preserve saved-checkpoint resumability, retry after 60s, and do not trip rate-limit group backoff", () => {
  const paused = new Set<string>();
  const deferredError = formatStorageUnavailableCooldownError(2);

  expect(isCheckpointResumeError(deferredError)).toBe(true);
  expect(hasSavedCheckpointError(deferredError)).toBe(true);
  expect(parseStorageUnavailableDeferrals(deferredError)).toBe(2);
  expect(parseStorageUnavailableDeferrals(formatContainerUnavailableCooldownError(2))).toBe(0);
  expect(parseContainerUnavailableDeferrals(deferredError)).toBe(0);

  const caltonDeferred = dayRow({
    source: "calton",
    attempts: 4,
    failedAttempts: 0,
    lastStartedAt: T0,
    lastCompletedAt: T0 + 5_000,
    lastError: deferredError,
  });

  // Waits out its 60s cooldown without blocking shared-origin peers (urg:aws).
  expect(
    dueSources({
      days: [caltonDeferred],
      enabledSources: ["calton", "central", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + STORAGE_UNAVAILABLE_COOLDOWN_MS - 1,
    }),
  ).toEqual(["central", "aero"]);

  // Becomes due right at STORAGE_UNAVAILABLE_COOLDOWN_MS with saved-progress priority.
  expect(
    dueSources({
      days: [caltonDeferred],
      enabledSources: ["calton", "aero"],
      pausedSources: paused,
      nowMs: T0 + 5_000 + STORAGE_UNAVAILABLE_COOLDOWN_MS,
    }),
  ).toEqual(["calton", "aero"]);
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
  expect(selectPassBatch({ due, maxSources: 12, largeSources: large })).toEqual(["calton"]);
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
  expect(selectPassBatch({ due, maxSources: 12, largeSources: large })).toEqual(["byot"]);
});

test("partitionPassExecutions separates pure-HTTP Worker lanes from bounded container lanes while serializing cross-runner conflict groups", () => {
  const containerSet = new Set(["allied", "vanderhaags", "northwest", "urgiis"]);
  const isHttpSource = (source: IngestionSourceDay["source"]) => !containerSet.has(source);

  const lanes = partitionPassExecutions({
    batch: [
      "allied",
      "vanderhaags",
      "northwest",
      "pontiac",
      "chesterfield",
      "harrys",
      "oemgarage",
      "chaz",
      "aero",
    ],
    isHttpSource,
    isSoloLarge: false,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  const containerLanes = lanes.filter((lane) => lane.kind === "container");
  const httpLanes = lanes.filter((lane) => lane.kind === "http");

  expect(containerLanes.map((lane) => lane.slotName)).toEqual(["pool-0", "pool-1"]);
  expect(containerLanes.flatMap((lane) => lane.sources)).toEqual([
    "allied",
    "northwest",
    "vanderhaags",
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

  // Explicit operator batch with cross-runner conflict group (urgiis container + pratt HTTP)
  // keeps both serialized in the same lane so 66.42.115.19 is never hit concurrently.
  const crossGroupLanes = partitionPassExecutions({
    batch: ["urgiis", "pratt", "aero"],
    isHttpSource,
    isSoloLarge: false,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  const sharedLane = crossGroupLanes.find((lane) => lane.sources.includes("urgiis"));
  expect(sharedLane?.sources).toEqual(["urgiis", "pratt"]);
  expect(crossGroupLanes.filter((lane) => lane.kind === "http").flatMap((l) => l.sources)).toEqual([
    "aero",
  ]);

  // Solo large container source still uses pool-large.
  const soloLarge = partitionPassExecutions({
    batch: ["urgiis"],
    isHttpSource,
    isSoloLarge: true,
    containerConcurrency: 2,
    httpConcurrency: 6,
  });

  expect(soloLarge).toEqual([{ kind: "container", slotName: "pool-large", sources: ["urgiis"] }]);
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

test("failing stale sources keep RETRY_DELAY_MS backoff and MAX_ATTEMPTS_PER_DAY cap and cannot hog the lane behind rate-limited cooldowns", () => {
  const paused = new Set<string>();
  const nowMs = Date.parse("2026-12-23T10:00:00Z");
  const hoursAgo = (hours: number) => nowMs - hours * 3_600_000;

  const lastPublishedAt = new Map<IngestionSourceDay["source"], number>([
    ["aero", hoursAgo(20)], // fresh cold
    ["byot", hoursAgo(90)], // stale cold
    ["ddauto", hoursAgo(200)], // very stale failing source
    ["pratt", hoursAgo(180)], // very stale failing source (exhausted)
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

  const prattExhausted = dayRow({
    source: "pratt",
    attempts: MAX_ATTEMPTS_PER_DAY,
    failedAttempts: MAX_ATTEMPTS_PER_DAY,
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

  // While ddauto is still inside its 2h backoff, it is excluded; pratt is exhausted;
  // chaz (429 cooldown loop) stays behind fresh untouched aero.
  expect(
    dueSources({
      days: [ddautoInBackoff, prattExhausted, chazCooldown],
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
      days: [ddautoRetryReady, prattExhausted, chazCooldown],
      enabledSources: ["ddauto", "pratt", "chaz", "aero", "byot"],
      pausedSources: paused,
      nowMs,
      lastPublishedAt,
    }),
  ).toEqual(["byot", "ddauto", "aero", "chaz"]);
});

test("selectPassBatch reserves periodic non-large batch turns so a giant stale large source cannot starve daily small sources", () => {
  const large = new Set(["urgiis", "byot"] as const);
  const startMs = Date.parse("2026-12-23T04:00:00Z");

  // Tick 0 (empty days): leading stale large source runs immediately.
  expect(
    selectPassBatch({
      due: ["urgiis", "aero", "budget", "chesterfield"],
      maxSources: 12,
      largeSources: large,
      days: [],
      nowMs: startMs,
    }),
  ).toEqual(["urgiis"]);

  // After 10m of large source running (< NON_LARGE_RESERVE_INTERVAL_MS): large keeps running solo.
  const urgiisAfterPass1 = dayRow({
    source: "urgiis",
    attempts: 1,
    lastStartedAt: startMs,
    lastCompletedAt: startMs + 7 * 60_000,
    lastError: CHECKPOINT_RESUME_ERROR,
  });

  expect(
    selectPassBatch({
      due: ["urgiis", "aero", "budget", "chesterfield"],
      maxSources: 12,
      largeSources: large,
      days: [urgiisAfterPass1],
      nowMs: startMs + NON_LARGE_RESERVE_INTERVAL_MS - 1,
    }),
  ).toEqual(["urgiis"]);

  // Once NON_LARGE_RESERVE_INTERVAL_MS elapses without a non-large turn,
  // selectPassBatch yields one tick to a full non-large batch (excluding large sources).
  expect(
    selectPassBatch({
      due: ["urgiis", "byot", "aero", "budget", "chesterfield"],
      maxSources: 12,
      largeSources: large,
      days: [urgiisAfterPass1],
      nowMs: startMs + NON_LARGE_RESERVE_INTERVAL_MS,
    }),
  ).toEqual(["aero", "budget", "chesterfield"]);

  // Chronic 429 cooldown loops in non-large do NOT interrupt a leading large source.
  const jolietCooldown = dayRow({
    source: "joliet",
    attempts: 3,
    lastStartedAt: startMs - 30 * 60_000,
    lastCompletedAt: startMs - 29 * 60_000,
    lastError: formatCheckpointCooldownError(300_000),
  });

  expect(
    selectPassBatch({
      due: ["urgiis", "joliet"],
      maxSources: 12,
      largeSources: large,
      days: [urgiisAfterPass1, jolietCooldown],
      nowMs: startMs + NON_LARGE_RESERVE_INTERVAL_MS + 60_000,
    }),
  ).toEqual(["urgiis"]);

  // Once a non-large batch starts, large source resumes immediately on the next tick.
  const aeroRecent = dayRow({
    source: "aero",
    attempts: 1,
    published: true,
    lastStartedAt: startMs + NON_LARGE_RESERVE_INTERVAL_MS,
    lastCompletedAt: startMs + NON_LARGE_RESERVE_INTERVAL_MS + 20_000,
    lastError: null,
  });

  expect(
    selectPassBatch({
      due: ["urgiis", "budget", "chesterfield"],
      maxSources: 12,
      largeSources: large,
      days: [urgiisAfterPass1, aeroRecent],
      nowMs: startMs + NON_LARGE_RESERVE_INTERVAL_MS + 5 * 60_000,
    }),
  ).toEqual(["urgiis"]);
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

  // 3. An actively IN-FLIGHT peer in urg:aws MUST still prevent concurrent requests to urg:aws!
  const aviationInFlight = dayRow({
    source: "aviation",
    attempts: 1,
    lastStartedAt: nowMs - 2 * 60_000,
    lastCompletedAt: null,
    lastError: null,
  });

  expect(
    dueSources({
      days: [caltonTransient, aviationInFlight],
      enabledSources: ["calton", "aviation", "aero"],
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
      const activeLarge = hasActiveLargeSource({ days, largeSources, nowMs });
      const due = baselineDue(days, nowMs);

      const batch = selectPassBatch({
        due,
        maxSources: 24,
        largeSources,
        activeLargeInFlight: activeLarge,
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

  // 2. Every small source publishes and NO small source waits longer than today!
  for (const source of smallSources) {
    const basePub = baseline.publishedAt.get(source);
    const optPub = option1.publishedAt.get(source);
    const baseStart = baseline.firstStartAt.get(source);
    const optStart = option1.firstStartAt.get(source);

    expect(optPub).toBeDefined();
    expect(basePub).toBeDefined();
    expect(optStart).toBeDefined();
    expect(baseStart).toBeDefined();
    expect(optStart ?? Infinity).toBeLessThanOrEqual(baseStart ?? 0);
    expect(optPub ?? Infinity).toBeLessThanOrEqual(basePub ?? 0);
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
