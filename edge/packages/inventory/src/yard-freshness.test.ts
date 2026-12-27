import { expect, test } from "bun:test";
import { activeIngestionSources } from "./source.ts";
import {
  CALL_BEFORE_YOU_GO_COPY,
  DAY_MS,
  DORMANT_YARD_PAGE_DAYS,
  FULL_SERVICE_HIDE_AFTER_DAYS,
  HOUR_MS,
  SELF_SERVICE_HIDE_AFTER_DAYS,
  STALE_LABEL_AFTER_DAYS,
  YardFreshness,
} from "./yard-freshness.ts";

function freshSourcePublications(now: number, overrides: ReadonlyMap<string, number | null>) {
  return activeIngestionSources.map((source) => ({
    source,
    publishedAt: overrides.has(source) ? (overrides.get(source) ?? null) : now,
  }));
}

test("exposes single-source-of-truth thresholds and 3-day UTC label formatting", () => {
  expect(STALE_LABEL_AFTER_DAYS).toBe(3);
  expect(SELF_SERVICE_HIDE_AFTER_DAYS).toBe(14);
  expect(FULL_SERVICE_HIDE_AFTER_DAYS).toBe(30);
  expect(DORMANT_YARD_PAGE_DAYS).toBe(60);
  expect(CALL_BEFORE_YOU_GO_COPY).toBe("Call before you go");

  const confirmedAt = Date.UTC(2026, 11, 13, 12, 13, 17);
  const justBeforeThreeDays = confirmedAt + 3 * DAY_MS - 1;
  const exactlyThreeDays = confirmedAt + 3 * DAY_MS;

  expect(YardFreshness.isStaleLabel(confirmedAt, justBeforeThreeDays)).toBe(false);
  expect(YardFreshness.staleLabel(confirmedAt, justBeforeThreeDays)).toBeNull();
  expect(YardFreshness.isStaleLabel(confirmedAt, exactlyThreeDays)).toBe(true);
  expect(YardFreshness.staleLabel(confirmedAt, exactlyThreeDays)).toBe("Last checked Dec 13");
  expect(YardFreshness.formatLastChecked(Date.UTC(2026, 11, 22, 7, 20, 56))).toBe(
    "Last checked Dec 22",
  );
  expect(YardFreshness.staleLabel(null, exactlyThreeDays)).toBeNull();
});

test("hides self_service, both, and unknown yards at 14 days and full_service yards at 30 days", () => {
  const now = Date.UTC(2027, 1, 15, 12, 0, 0);
  const thirteenDaysAgo = now - 13 * DAY_MS;
  const fourteenDaysAgo = now - 14 * DAY_MS;
  const twentyNineDaysAgo = now - 29 * DAY_MS;
  const thirtyDaysAgo = now - 30 * DAY_MS;

  const publications = freshSourcePublications(
    now,
    new Map([
      ["pyp", now],
      ["clearsalvage", fourteenDaysAgo],
      ["alsauto", twentyNineDaysAgo],
      ["allied", thirtyDaysAgo],
      ["urgiis", now],
    ]),
  );

  const visibility = YardFreshness.evaluateVisibility({
    capturedAt: now,
    publications,
    ownerHidden: [],
    yards: [
      { source: "pyp", code: "fresh", confirmedAt: now },
      { source: "pyp", code: "lagging-13d", confirmedAt: thirteenDaysAgo },
      { source: "pyp", code: "expired-14d", confirmedAt: fourteenDaysAgo },
      { source: "clearsalvage", code: "dubois", confirmedAt: fourteenDaysAgo },
      { source: "alsauto", code: "franklin", confirmedAt: twentyNineDaysAgo },
      { source: "allied", code: "main", confirmedAt: thirtyDaysAgo },
      { source: "urgiis", code: "fresh-yard", confirmedAt: now },
      { source: "urgiis", code: "unmapped-unknown", confirmedAt: fourteenDaysAgo },
      { source: "urgiis", code: "norbs", confirmedAt: twentyNineDaysAgo },
    ],
  });

  expect(visibility.outageGuardActive).toBe(false);
  expect(visibility.hiddenSources).toEqual(new Set(["clearsalvage", "allied"]));
  expect(visibility.hiddenYards).toEqual([
    { source: "pyp", code: "expired-14d" },
    { source: "urgiis", code: "unmapped-unknown" },
  ]);
  expect(visibility.isYardHidden("pyp", "lagging-13d")).toBe(false);
  expect(visibility.isYardHidden("pyp", "expired-14d")).toBe(true);
  expect(visibility.isYardHidden("clearsalvage", "dubois")).toBe(true);
  expect(visibility.isYardHidden("alsauto", "franklin")).toBe(false);
  expect(visibility.isYardHidden("allied", "main")).toBe(true);
  expect(visibility.isYardHidden("urgiis", "fresh-yard")).toBe(false);
  expect(visibility.isYardHidden("urgiis", "unmapped-unknown")).toBe(true);
  expect(visibility.isYardHidden("urgiis", "norbs")).toBe(false);

  const norbsExpired = YardFreshness.evaluateVisibility({
    capturedAt: now,
    publications,
    ownerHidden: [],
    yards: [
      { source: "urgiis", code: "fresh-yard", confirmedAt: now },
      { source: "urgiis", code: "norbs", confirmedAt: thirtyDaysAgo },
    ],
  });

  expect(norbsExpired.hiddenSources.has("urgiis")).toBe(false);
  expect(norbsExpired.hiddenYards).toEqual([{ source: "urgiis", code: "norbs" }]);
  expect(norbsExpired.isYardHidden("urgiis", "norbs")).toBe(true);
  expect(norbsExpired.isYardHidden("urgiis", "fresh-yard")).toBe(false);
});

test("one-time 2026-12-26 switch transition keeps ddauto hidden while returning alsauto and labeling norbs and upullrparts", () => {
  const dec26 = Date.UTC(2026, 11, 26, 20, 35, 0);
  const ddautoAt = Date.UTC(2026, 11, 14, 5, 1, 0);
  const alsautoAt = Date.UTC(2026, 11, 12, 7, 3, 59);
  const norbsAt = Date.UTC(2026, 11, 13, 12, 13, 17);
  const clearsalvageAt = Date.UTC(2026, 11, 4, 7, 12, 26);
  const michigantruckAt = Date.UTC(2026, 10, 23, 7, 2, 7);
  const upullrpartsAt = Date.UTC(2026, 11, 22, 7, 20, 56);

  const publications = freshSourcePublications(
    dec26,
    new Map([
      ["ddauto", ddautoAt],
      ["alsauto", alsautoAt],
      ["clearsalvage", clearsalvageAt],
      ["michigantruck", michigantruckAt],
      ["upullrparts", upullrpartsAt],
      ["urgiis", dec26],
    ]),
  );

  const yards = [
    { source: "michigantruck", code: "westland", confirmedAt: michigantruckAt },
    { source: "clearsalvage", code: "dubois", confirmedAt: clearsalvageAt },
    { source: "alsauto", code: "franklin", confirmedAt: alsautoAt },
    { source: "urgiis", code: "norbs", confirmedAt: norbsAt },
    { source: "urgiis", code: "fresh", confirmedAt: dec26 },
    { source: "ddauto", code: "logan", confirmedAt: ddautoAt },
    { source: "upullrparts", code: "UPRRP-1", confirmedAt: upullrpartsAt },
    { source: "upullrparts", code: "UPRRP-2", confirmedAt: upullrpartsAt },
    { source: "upullrparts", code: "UPRRP-3", confirmedAt: upullrpartsAt },
  ];

  const onSwitch = YardFreshness.evaluateVisibility({
    capturedAt: dec26,
    publications,
    ownerHidden: ["michigantruck"],
    yards,
  });

  expect(onSwitch.hiddenSources).toEqual(new Set(["michigantruck", "clearsalvage", "ddauto"]));
  expect(onSwitch.hiddenYards).toEqual([]);
  expect(onSwitch.isYardHidden("ddauto", "logan")).toBe(true);
  expect(onSwitch.isYardHidden("clearsalvage", "dubois")).toBe(true);
  expect(onSwitch.isYardHidden("michigantruck", "westland")).toBe(true);
  expect(onSwitch.isYardHidden("alsauto", "franklin")).toBe(false);
  expect(onSwitch.isYardHidden("urgiis", "norbs")).toBe(false);
  expect(onSwitch.isYardHidden("upullrparts", "UPRRP-1")).toBe(false);

  expect(YardFreshness.staleLabel(alsautoAt, dec26)).toBe("Last checked Dec 12");
  expect(YardFreshness.staleLabel(norbsAt, dec26)).toBe("Last checked Dec 13");
  expect(YardFreshness.staleLabel(upullrpartsAt, dec26)).toBe("Last checked Dec 22");

  // Once ddauto confirms freshly after switch, it returns immediately and later gets the full 14-day window.
  const jan10 = Date.UTC(2027, 0, 10, 12, 0, 0);
  const ddautoFreshAt = Date.UTC(2026, 11, 29, 12, 0, 0);

  const afterRecovery = YardFreshness.evaluateVisibility({
    capturedAt: jan10,
    publications: freshSourcePublications(jan10, new Map([["ddauto", ddautoFreshAt]])),
    ownerHidden: [],
    yards: [{ source: "ddauto", code: "logan", confirmedAt: ddautoFreshAt }],
  });

  expect(afterRecovery.isYardHidden("ddauto", "logan")).toBe(false);
});

test("widespread outage guard holds automatic per-yard hides while preserving owner hides", () => {
  const now = Date.UTC(2026, 11, 26, 20, 0, 0);
  const outageCount = Math.ceil(activeIngestionSources.length * 0.2);

  const staleSources = new Set<string>(activeIngestionSources.slice(0, outageCount));

  const publications = activeIngestionSources.map((source) => ({
    source,
    publishedAt: staleSources.has(source) ? now - 37 * HOUR_MS : now,
  }));

  const visibility = YardFreshness.evaluateVisibility({
    capturedAt: now,
    publications,
    ownerHidden: ["michigantruck"],
    yards: [
      { source: "michigantruck", code: "westland", confirmedAt: now - 33 * DAY_MS },
      { source: "clearsalvage", code: "dubois", confirmedAt: now - 22 * DAY_MS },
      { source: "ddauto", code: "logan", confirmedAt: Date.UTC(2026, 11, 14, 5, 1, 0) },
      { source: "urgiis", code: "norbs", confirmedAt: now - 31 * DAY_MS },
    ],
  });

  expect(visibility.outageGuardActive).toBe(true);
  expect(visibility.hiddenSources).toEqual(new Set(["michigantruck"]));
  expect(visibility.hiddenYards).toEqual([]);
  expect(visibility.isYardHidden("michigantruck", "westland")).toBe(true);
  expect(visibility.isYardHidden("clearsalvage", "dubois")).toBe(false);
  expect(visibility.isYardHidden("ddauto", "logan")).toBe(false);
  expect(visibility.isYardHidden("urgiis", "norbs")).toBe(false);
});

test("stale-only yard subset with sourcesWithFreshYards matches full-yard visibility", () => {
  const now = Date.UTC(2027, 1, 15, 12, 0, 0);
  const fourteenDaysAgo = now - 14 * DAY_MS;
  const thirtyDaysAgo = now - 30 * DAY_MS;
  const fourDaysAgo = now - 4 * DAY_MS;

  const publications = freshSourcePublications(
    now,
    new Map([
      ["pyp", now],
      ["urgiis", now],
      ["clearsalvage", fourteenDaysAgo],
      ["upullrparts", fourDaysAgo],
    ]),
  );

  const fullYards = [
    { source: "pyp", code: "fresh", confirmedAt: now },
    { source: "pyp", code: "expired", confirmedAt: fourteenDaysAgo },
    { source: "urgiis", code: "fresh", confirmedAt: now },
    { source: "urgiis", code: "norbs", confirmedAt: thirtyDaysAgo },
    { source: "clearsalvage", code: "dubois", confirmedAt: fourteenDaysAgo },
    { source: "upullrparts", code: "UPRRP-1", confirmedAt: fourDaysAgo },
  ];

  const staleOnlyYards = fullYards.filter((y) => YardFreshness.isStaleLabel(y.confirmedAt, now));
  const sourcesWithFreshYards = new Set(["pyp", "urgiis"]);

  const full = YardFreshness.evaluateVisibility({
    capturedAt: now,
    publications,
    ownerHidden: ["michigantruck"],
    yards: fullYards,
  });

  const compact = YardFreshness.evaluateVisibility({
    capturedAt: now,
    publications,
    ownerHidden: ["michigantruck"],
    yards: staleOnlyYards,
    sourcesWithFreshYards,
  });

  expect(compact.hiddenSources).toEqual(full.hiddenSources);
  expect(compact.hiddenYards).toEqual(full.hiddenYards);
  expect(compact.outageGuardActive).toBe(full.outageGuardActive);

  for (const yard of fullYards) {
    expect(compact.isYardHidden(yard.source, yard.code)).toBe(
      full.isYardHidden(yard.source, yard.code),
    );
  }
});

test("vehicleConfirmedAt chooses the older of yard confirmation and vehicle last_seen_at", () => {
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);
  const freshYardAt = now - 2 * HOUR_MS;
  const keptVehicleAt = Date.UTC(2026, 11, 20, 10, 0, 0);

  expect(YardFreshness.vehicleConfirmedAt(freshYardAt, keptVehicleAt)).toBe(keptVehicleAt);
  expect(YardFreshness.vehicleConfirmedAt(keptVehicleAt, freshYardAt)).toBe(keptVehicleAt);
  expect(YardFreshness.vehicleConfirmedAt(null, keptVehicleAt)).toBe(keptVehicleAt);
  expect(YardFreshness.vehicleConfirmedAt(freshYardAt, null)).toBe(freshYardAt);
  expect(
    YardFreshness.staleLabel(YardFreshness.vehicleConfirmedAt(freshYardAt, keptVehicleAt), now),
  ).toBe("Last checked Dec 20");
});
