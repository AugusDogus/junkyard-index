import { Schema } from "effect";
import { activeIngestionSources, IngestionSource } from "./source.ts";
import { YardService } from "./yard-service.ts";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

export const STALE_LABEL_AFTER_DAYS = 3;
export const SELF_SERVICE_HIDE_AFTER_DAYS = 14;
export const FULL_SERVICE_HIDE_AFTER_DAYS = 30;
export const DORMANT_YARD_PAGE_DAYS = 60;
export const OUTAGE_STALE_AFTER_HOURS = 36;
export const OUTAGE_SOURCE_RATIO = 0.2;

export const STALE_LABEL_AFTER_MS = STALE_LABEL_AFTER_DAYS * DAY_MS;
export const CALL_BEFORE_YOU_GO_COPY = "Call before you go";

// One-time transition carry-over for the 2026-12-26 switch from the legacy 7-day
// source-level hide rule to the 14d/30d per-yard hide rule (NOT a lasting rule).
// Sources already hidden under the legacy 7-day rule at switch time stay hidden
// unless they have at least 7 days remaining before their new per-yard hide limit:
// - ddauto (2026-12-14, self-service, 14d limit, < 2d left) stays hidden instead
//   of briefly reappearing for 2 days and vanishing again; this carry-over naturally
//   expires on 2026-12-28 when the standard 14-day limit takes over.
// - alsauto (2026-12-12, full-service, 30d limit, > 15d left) returns immediately
//   with the "Last checked Dec 12" label.
const SWITCH_AT_MS = Date.UTC(2026, 11, 26);
const LEGACY_SOURCE_HIDE_AFTER_MS = 7 * DAY_MS;
const SWITCH_MIN_REMAINING_MS = 7 * DAY_MS;

const isSource = Schema.is(IngestionSource);

const monthDayUtc = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

export interface YardConfirmation {
  readonly source: string;
  readonly code: string;
  readonly confirmedAt: number | null;
}

export interface HiddenYardRef {
  readonly source: IngestionSource;
  readonly code: string;
}

export interface YardVisibilityEvaluation {
  readonly hiddenSources: ReadonlySet<string>;
  readonly hiddenYards: readonly HiddenYardRef[];
  readonly hiddenYardKeys: ReadonlySet<string>;
  readonly outageGuardActive: boolean;
  readonly latest: number | null;
  readonly isYardHidden: (source: string, code: string) => boolean;
}

function yardKey(source: string, code: string): string {
  return `${source}:${code}`;
}

function hideAfterDays(service: YardService): number {
  return service.kind === "full_service"
    ? FULL_SERVICE_HIDE_AFTER_DAYS
    : SELF_SERVICE_HIDE_AFTER_DAYS;
}

function hideAfterDaysForYard(source: string, code: string): number {
  if (!isSource(source)) return SELF_SERVICE_HIDE_AFTER_DAYS;

  return hideAfterDays(YardService.resolve(source, code));
}

function isStaleLabel(confirmedAt: number | null, now: number): boolean {
  return confirmedAt !== null && now - confirmedAt >= STALE_LABEL_AFTER_MS;
}

function formatLastChecked(confirmedAt: number): string {
  return `Last checked ${monthDayUtc.format(new Date(confirmedAt))}`;
}

function vehicleConfirmedAt(
  yardConfirmedAt: number | null,
  lastSeenAt: number | null,
): number | null {
  return yardConfirmedAt === null
    ? lastSeenAt
    : lastSeenAt === null
      ? yardConfirmedAt
      : Math.min(yardConfirmedAt, lastSeenAt);
}

function staleLabel(confirmedAt: number | null, now: number): string | null {
  if (confirmedAt === null || !isStaleLabel(confirmedAt, now)) return null;

  return formatLastChecked(confirmedAt);
}

function isYardExpired(
  source: string,
  code: string,
  confirmedAt: number | null,
  sourceLatest: number | null,
  now: number,
): boolean {
  const limitMs = hideAfterDaysForYard(source, code) * DAY_MS;

  if (confirmedAt === null) return true;

  if (now - confirmedAt >= limitMs) return true;

  if (
    now >= SWITCH_AT_MS &&
    confirmedAt < SWITCH_AT_MS &&
    sourceLatest !== null &&
    SWITCH_AT_MS - sourceLatest > LEGACY_SOURCE_HIDE_AFTER_MS
  ) {
    const remainingAtSwitch = limitMs - (SWITCH_AT_MS - confirmedAt);

    if (remainingAtSwitch < SWITCH_MIN_REMAINING_MS) return true;
  }

  return false;
}

function evaluateVisibility(input: {
  readonly capturedAt: number;
  readonly publications: readonly {
    readonly source: string;
    readonly publishedAt: number | null;
  }[];
  readonly ownerHidden: readonly string[];
  readonly yards?: readonly YardConfirmation[];
  /**
   * Sources known to have at least one live yard fresher than the 3-day stale
   * cutoff when `yards` carries only the >3-day stale subset (per-search path).
   */
  readonly sourcesWithFreshYards?: ReadonlySet<string>;
}): YardVisibilityEvaluation {
  const { capturedAt, publications, ownerHidden, yards, sourcesWithFreshYards } = input;
  const sourceLatest = new Map<string, number | null>();

  for (const row of publications) {
    const prior = sourceLatest.get(row.source) ?? null;

    if (row.publishedAt !== null && (prior === null || row.publishedAt > prior)) {
      sourceLatest.set(row.source, row.publishedAt);
    } else if (!sourceLatest.has(row.source)) {
      sourceLatest.set(row.source, row.publishedAt);
    }
  }

  const yardsBySource = new Map<string, YardConfirmation[]>();

  for (const yard of yards ?? []) {
    const existing = yardsBySource.get(yard.source);

    if (existing) existing.push(yard);
    else yardsBySource.set(yard.source, [yard]);

    if (yard.confirmedAt !== null) {
      const prior = sourceLatest.get(yard.source) ?? null;

      if (prior === null || yard.confirmedAt > prior) {
        sourceLatest.set(yard.source, yard.confirmedAt);
      }
    }
  }

  let staleSources = 0;
  let latest: number | null = null;

  for (const source of activeIngestionSources) {
    const at = sourceLatest.get(source) ?? null;

    if (at === null || capturedAt - at > OUTAGE_STALE_AFTER_HOURS * HOUR_MS) staleSources++;

    if (at !== null && (latest === null || at > latest)) latest = at;
  }

  // A widespread ingestion outage holds automatically hidden inventory on the site.
  const outageGuardActive =
    staleSources >= Math.ceil(activeIngestionSources.length * OUTAGE_SOURCE_RATIO);

  const hiddenSources = new Set<string>(ownerHidden);
  const hiddenYards: HiddenYardRef[] = [];
  const hiddenYardKeys = new Set<string>();

  if (!outageGuardActive) {
    for (const source of activeIngestionSources) {
      if (hiddenSources.has(source)) continue;

      const latestForSource = sourceLatest.get(source) ?? null;
      const sourceYards = yardsBySource.get(source);

      if (sourceYards && sourceYards.length > 0) {
        const expired: YardConfirmation[] = [];

        for (const yard of sourceYards) {
          if (isYardExpired(source, yard.code, yard.confirmedAt, latestForSource, capturedAt)) {
            expired.push(yard);
          }
        }

        if (expired.length === sourceYards.length && !sourcesWithFreshYards?.has(source)) {
          hiddenSources.add(source);
        } else {
          for (const yard of expired) {
            hiddenYards.push({ source, code: yard.code });
            hiddenYardKeys.add(yardKey(source, yard.code));
          }
        }
      } else if (isYardExpired(source, "", latestForSource, latestForSource, capturedAt)) {
        hiddenSources.add(source);
      }
    }
  }

  for (const yard of yards ?? []) {
    if (hiddenSources.has(yard.source)) {
      hiddenYardKeys.add(yardKey(yard.source, yard.code));
    }
  }

  const isYardHidden = (source: string, code: string) =>
    hiddenSources.has(source) || hiddenYardKeys.has(yardKey(source, code));

  return {
    hiddenSources,
    hiddenYards,
    hiddenYardKeys,
    outageGuardActive,
    latest,
    isYardHidden,
  };
}

export const YardFreshness = {
  yardKey,
  hideAfterDays,
  hideAfterDaysForYard,
  isStaleLabel,
  formatLastChecked,
  vehicleConfirmedAt,
  staleLabel,
  evaluateVisibility,
} as const;
