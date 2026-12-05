import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { keepsModelCensusVin } from "../bristol/owners.ts";
import { CensusPlan } from "./contracts.ts";
import { sourceQuality } from "./source-policy.ts";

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

test("Central requires its Franklin yard and at least 1985 vehicles", () => {
  const central = {
    ...plan,
    source: "central",
    priorAccepted: 1985,
    yards: [{ code: "franklin", disposition: "accepted" }],
    expected: { raw: 1985, unique: 1985, processed: 1985, rejected: 0 },
  } satisfies CensusPlan;

  expect(fails(central)).toBe(false);
  expect(fails({ ...central, yards: [{ code: "other", disposition: "accepted" }] })).toBe(true);
  expect(fails({ ...central, expected: { ...central.expected, unique: 1984 } })).toBe(true);
});

test("Central preserves higher-priority live owners and can reclaim lower-priority VINs", () => {
  expect(keepsModelCensusVin("central", "aviation")).toBe(true);
  expect(keepsModelCensusVin("central", "jimsimport")).toBe(false);
  expect(keepsModelCensusVin("central", "central")).toBe(false);
});

test("Franklin requires its own yard, prior count and ordinary acquisition dates", () => {
  const franklin = {
    ...plan,
    source: "alsauto",
    priorAccepted: 460,
    yards: [{ code: "franklin", disposition: "accepted" }],
    expected: { raw: 231, processed: 231, unique: 231, rejected: 0 },
  } satisfies CensusPlan;

  expect(fails(franklin, startedAt - 61 * day)).toBe(false);
  expect(fails(franklin, startedAt - 61 * day - 1)).toBe(true);
  expect(fails(franklin, startedAt + day + 1)).toBe(true);
  expect(fails(franklin)).toBe(true);
  expect(fails({ ...franklin, priorAccepted: 464 }, startedAt)).toBe(true);
  expect(
    fails({ ...franklin, yards: [{ code: "other", disposition: "accepted" }] }, startedAt),
  ).toBe(true);
});

test("Littleton retains its absolute floor, physical yard and live owner priority", () => {
  const littleton = {
    ...plan,
    source: "littleton",
    priorAccepted: 359,
    yards: [{ code: "littleton", disposition: "accepted" }],
    expected: { raw: 400, unique: 359, processed: 361, rejected: 2 },
  } satisfies CensusPlan;

  expect(fails(littleton)).toBe(false);
  expect(fails({ ...littleton, yards: [{ code: "franklin", disposition: "accepted" }] })).toBe(
    true,
  );
  expect(fails({ ...littleton, expected: { ...littleton.expected, unique: 358 } })).toBe(true);
  expect(keepsModelCensusVin("littleton", "pullsavewa")).toBe(true);
  expect(keepsModelCensusVin("littleton", "michigantruck")).toBe(false);
});
