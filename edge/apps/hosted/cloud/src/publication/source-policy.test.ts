import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { CensusPlan } from "./contracts.ts";
import { sourceQuality, urgiisYardQuality } from "./source-policy.ts";

const day = 86_400_000;
const startedAt = Date.parse("2026-08-11T07:00:00Z");

const plan = Schema.decodeUnknownSync(CensusPlan)({
  source: "row52",
  day: "2026-08-11",
  runId: "quality-fixture",
  closureSha256: "a".repeat(64),
  startedAt,
  priorAccepted: 20_001,
  parts: ["b".repeat(64)],
  yards: [{ code: "1", disposition: "accepted" }],
  expected: { raw: 10_000, processed: 10_000, rejected: 0, unique: 10_000 },
});

const fails = (candidate: CensusPlan, latest: number | null = null) =>
  sourceQuality(candidate, latest) !== null;

test("Row52 requires both its absolute floor and half its latest accepted source census", () => {
  expect(fails(plan)).toBe(false);
  expect(fails({ ...plan, expected: { ...plan.expected, unique: 9_999 }, priorAccepted: 1 })).toBe(
    true,
  );
  expect(fails({ ...plan, priorAccepted: 20_002 })).toBe(true);
});

test("a feed exactly 30 days old qualifies, one millisecond older fails, and undated feeds qualify", () => {
  expect(fails(plan, startedAt - 30 * day)).toBe(false);
  expect(fails(plan, startedAt - 30 * day - 1)).toBe(true);
  expect(fails(plan, null)).toBe(false);
});

test("duplicate and rejection gates include native duplicate reports and preserve exact thresholds", () => {
  const sample = (processed: number, unique: number, rejected: number, reportedDuplicates = 0) =>
    fails({
      ...plan,
      expected: { raw: processed, processed, unique, rejected, reportedDuplicates },
    });

  expect(sample(16_000, 12_000, 0)).toBe(false);
  expect(sample(16_001, 12_000, 0)).toBe(true);
  expect(sample(12_000, 12_000, 0, 4_001)).toBe(true);
  expect(sample(20_000, 18_000, 2_000)).toBe(false);
  expect(sample(20_000, 17_999, 2_001)).toBe(true);
});

test("Hollander uses only accepted yard floors and requires an explicit disposition for its full roster", () => {
  const [first] = HOLLANDER_YARDS;
  expect(first).toBeDefined();

  if (!first) throw new Error("The pinned Hollander roster is empty.");

  const candidate = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "hollanderstores",
    priorAccepted: first.minimum,
    yards: HOLLANDER_YARDS.map((y) => ({
      code: y.code,
      disposition: y.code === first.code ? "accepted" : "preserved",
    })),
    expected: { raw: first.minimum, processed: first.minimum, rejected: 0, unique: first.minimum },
  });

  expect(fails(candidate)).toBe(false);
  expect(
    fails({ ...candidate, expected: { ...candidate.expected, unique: first.minimum - 1 } }),
  ).toBe(true);
  expect(fails({ ...candidate, yards: [{ code: first.code, disposition: "accepted" }] })).toBe(
    true,
  );
});

test("Calton requires its sole reviewed yard and the accepted source floor", () => {
  const candidate = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "calton",
    priorAccepted: 8_366,
    yards: [{ code: "elkridge", disposition: "accepted" }],
    expected: { raw: 4_183, processed: 4_183, rejected: 0, unique: 4_183 },
  });

  expect(fails(candidate)).toBe(false);
  expect(fails({ ...candidate, yards: [{ code: "other", disposition: "accepted" }] })).toBe(true);
  expect(
    fails({ ...candidate, expected: { raw: 4_182, processed: 4_182, rejected: 0, unique: 4_182 } }),
  ).toBe(true);
});

test("Northwest qualifies only the Anchorage yard and holds inventories below 2229 donors", () => {
  const candidate = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "northwest",
    priorAccepted: 4458,
    yards: [{ code: "anchorage", disposition: "accepted" }],
    expected: { raw: 2229, processed: 2229, rejected: 0, unique: 2229 },
  });

  expect(fails(candidate)).toBe(false);
  expect(fails({ ...candidate, yards: [{ code: "other", disposition: "accepted" }] })).toBe(true);
  expect(
    fails({
      ...candidate,
      priorAccepted: 1,
      expected: { raw: 2228, processed: 2228, rejected: 0, unique: 2228 },
    }),
  ).toBe(true);
});

test("slow-turnover sources honor their 60-day freshness window and all 94 sources validate", () => {
  const aviation = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "aviation",
    priorAccepted: 1_550,
    yards: [{ code: "aviation", disposition: "accepted" }],
    expected: { raw: 775, processed: 775, rejected: 0, unique: 775 },
  });

  expect(fails(aviation, startedAt - 60 * day)).toBe(false);
  expect(fails(aviation, startedAt - 60 * day - 1)).toBe(true);
  expect(fails({ ...aviation, expected: { ...aviation.expected, unique: 774 } })).toBe(true);
});

test("a blocked URG yard does not count against the yards that were read", () => {
  // December 24, 2026: four of nine yards were read, 8,823 cars.
  const read = ["chucks", "eagle-martinsburg", "higgins", "linders"];
  const preserved = ["ace-st-paul", "chuckran", "lambert", "norbs", "stroud"];

  const candidate = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "urgiis",
    priorAccepted: 8_925,
    yards: [
      ...read.map((code) => ({ code, disposition: "accepted" })),
      ...preserved.map((code) => ({ code, disposition: "preserved" })),
    ],
    expected: {
      raw: 9_489,
      processed: 9_489,
      rejected: 568,
      unique: 8_823,
      reportedDuplicates: 98,
    },
  });

  expect(fails(candidate)).toBe(false);
  // The four yards' floors total 2,932.
  expect(
    fails({ ...candidate, priorAccepted: 1, expected: { ...candidate.expected, unique: 2_931 } }),
  ).toBe(true);
  expect(fails({ ...candidate, priorAccepted: 17_648 })).toBe(true);
});

test("each URG yard must meet its own floor and keep half its last count", () => {
  const eagle = { code: "eagle-martinsburg", accepted: 1_385, prior: 1_447 };
  expect(urgiisYardQuality([eagle, { code: "linders", accepted: 3_314, prior: 3_316 }])).toBeNull();
  expect(urgiisYardQuality([{ ...eagle, accepted: 481, prior: 0 }])).toContain("eagle-martinsburg");
  expect(urgiisYardQuality([{ ...eagle, accepted: 722 }])).toContain("eagle-martinsburg");
  expect(urgiisYardQuality([{ ...eagle, accepted: 723 }])).toBeNull();
  expect(urgiisYardQuality([{ ...eagle, accepted: 500, kept: 223 }])).toBeNull();
  expect(urgiisYardQuality([{ ...eagle, accepted: 500, kept: 222 }])).toContain(
    "eagle-martinsburg",
  );
  expect(urgiisYardQuality([{ code: "unreviewed", accepted: 9_000, prior: 0 }])).toContain(
    "no reviewed inventory floor",
  );
});

test("sourceQuality counts kept vehicles toward the inventory floor without relaxing staged ratios", () => {
  const lowStaged = {
    ...plan,
    priorAccepted: 20_000,
    expected: { raw: 8_000, processed: 8_000, rejected: 0, unique: 8_000 },
  };

  expect(sourceQuality(lowStaged, null, 0)).not.toBeNull();
  expect(sourceQuality(lowStaged, null, 2_000)).toBeNull();
});

test("sourceQuality honors engineValidated plans for small-yard drops and elevated rejection ratios while keeping legacy sourceQuality strict", () => {
  const smallYardDropLegacy = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "rustyhook",
    priorAccepted: 21,
    yards: [{ code: "rustyhook", disposition: "accepted" }],
    expected: { raw: 4, processed: 4, rejected: 0, unique: 4 },
  });

  const smallYardDropEngine = Schema.decodeUnknownSync(CensusPlan)({
    ...smallYardDropLegacy,
    engineValidated: true,
  });

  expect(sourceQuality(smallYardDropLegacy, null)).not.toBeNull();
  expect(sourceQuality(smallYardDropEngine, null)).toBeNull();

  const elevatedRejectLegacy = Schema.decodeUnknownSync(CensusPlan)({
    ...plan,
    source: "alshned",
    priorAccepted: 86,
    yards: [{ code: "bristol", disposition: "accepted" }],
    expected: { raw: 97, processed: 97, rejected: 11, unique: 86 },
  });

  const elevatedRejectEngine = Schema.decodeUnknownSync(CensusPlan)({
    ...elevatedRejectLegacy,
    engineValidated: true,
  });

  expect(sourceQuality(elevatedRejectLegacy, null)).not.toBeNull();
  expect(sourceQuality(elevatedRejectEngine, null)).toBeNull();

  // Engine-validated plans still enforce at least one accepted yard, processed >= unique,
  // the 25% duplicate cap, and the 30/60-day feed freshness limit.
  const badProcessedEngine = {
    ...elevatedRejectEngine,
    expected: { raw: 97, processed: 80, rejected: 11, unique: 86 },
  };

  expect(sourceQuality(badProcessedEngine, null)).not.toBeNull();

  const excessiveDuplicatesEngine = {
    ...elevatedRejectEngine,
    expected: { raw: 200, processed: 200, rejected: 0, unique: 100, reportedDuplicates: 100 },
  };

  expect(sourceQuality(excessiveDuplicatesEngine, null)).not.toBeNull();
  expect(sourceQuality(elevatedRejectEngine, startedAt - 30 * day)).toBeNull();
  expect(sourceQuality(elevatedRejectEngine, startedAt - 30 * day - 1)).not.toBeNull();
});
