import { expect, test } from "bun:test";
import type { runHollanderSource } from "@junkyard-index/crawlers/hollander-source";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { hollanderPublication, readHollanderPart } from "./publication.ts";

type Stage = Parameters<Parameters<typeof runHollanderSource>[0]["stageYard"]>[0];

const first = HOLLANDER_YARDS[0];
const second = HOLLANDER_YARDS[1];

const winner = {
  source: "hollanderstores" as const,
  day: "2026-11-30",
  runId: "9d8a24bd-783a-4402-9263-48405592a980",
  manifestSha256: "a".repeat(64),
  nativeReceipt: "a".repeat(64),
  checkpointSha256: "b".repeat(64),
};

const startedAt = Date.parse(winner.day + "T10:00:00Z");
const protectedVin = "A0000000000000999";

function yardStage(yard: typeof first | typeof second, count: number): Stage {
  return {
    code: yard.code,
    warnings: [],
    observedVins: [protectedVin],
    vehicles: Array.from({ length: count }, (_, i) => ({
      source: "hollanderstores",
      vin: (yard === first ? "1" : "2") + String(i).padStart(16, "0"),
      year: 2004,
      make: "FORD",
      model: "Focus",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.state,
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: yard.websiteUrl,
      partsUrl: yard.websiteUrl,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    })),
  };
}

function inMemory() {
  const files = new Map<string, Uint8Array>();

  return {
    files,
    putIfAbsent: async (key: string, bytes: Uint8Array) => {
      const existing = files.get(key);

      if (existing) expect(existing).toEqual(bytes);
      else files.set(key, bytes);
    },
    read: async (key: string, limit: number) => {
      const bytes = files.get(key);

      if (!bytes || bytes.length > limit) throw new Error("Missing staged test part.");

      return bytes;
    },
  };
}

function verdict() {
  return {
    count: 1033,
    acceptedYards: [first.code, second.code],
    preserved: HOLLANDER_YARDS.slice(2).map((yard) => ({
      code: yard.code,
      reason: "Closing drift",
    })),
    observedVins: [protectedVin],
    warnings: [],
    accounting: {
      recordsProcessed: 1300,
      recordsExcluded: 264,
      recordsRejected: 2,
      duplicateVehicles: 1,
    },
    perYard: [
      { code: first.code, accepted: 1001, rejected: 1, duplicates: 1, total: 1003 },
      { code: second.code, accepted: 32, rejected: 1, duplicates: 0, total: 33 },
    ],
    requests: {
      opening: HOLLANDER_YARDS.length,
      closing: HOLLANDER_YARDS.length,
      lookupBatches: 1,
      total: HOLLANDER_YARDS.length * 2 + 1,
    },
  };
}

test("stages bounded parts and reconciles preserved yards, protected VINs and all terminal counters", async () => {
  const archive = inMemory();
  const { stageYard, close } = hollanderPublication(winner, archive);
  await stageYard(yardStage(first, 1001));
  await stageYard(yardStage(second, 32));
  const plan = await close(verdict(), startedAt, 1100);
  expect(plan.priorAccepted).toBe(1100);
  expect(plan.closureSha256).toBe(winner.manifestSha256);
  expect(plan.expected).toEqual({
    raw: 1300,
    processed: 1036,
    rejected: 2,
    unique: 1033,
    reportedDuplicates: 1,
  });
  expect(plan.yards.filter((y) => y.disposition === "preserved")).toHaveLength(
    HOLLANDER_YARDS.length - 2,
  );

  const data = await Promise.all(
    plan.parts.map((sha, i) => readHollanderPart(winner, archive, i, sha)),
  );

  expect(data.map((p) => p.vehicles.length)).toEqual([1000, 1, 32, 0]);
  expect(data.flatMap((p) => p.yards.map((yard) => yard.code))).toEqual([first.code, second.code]);
  expect(data.at(-1)).toMatchObject({ raw: 267, processed: 3, rejected: 2, reportedDuplicates: 1 });

  for (const part of data)
    for (const listing of part.vehicles)
      expect(part.observed).toContainEqual({
        vin: listing.vin,
        locationCode: listing.locationCode,
      });
  expect(data.flatMap((p) => p.observed.filter((v) => v.vin === protectedVin))).toEqual([
    { vin: protectedVin, locationCode: first.code },
    { vin: protectedVin, locationCode: second.code },
  ]);
  expect(await close(verdict(), startedAt, 1100)).toEqual(plan);
  const key = [...archive.files.keys()][0];
  const original = data[0];

  if (!key || !original) throw new Error("Missing staged test part.");
  archive.files.set(key, new TextEncoder().encode(JSON.stringify({ ...original, raw: 5000 })));
  await expect(readHollanderPart(winner, archive, 0, plan.parts[0])).rejects.toThrow("differs");
});

test("refuses to close on missing stages, altered scoped identities, conflicting dispositions or changed counters", async () => {
  const archive = inMemory();
  const { stageYard, close } = hollanderPublication(winner, archive);
  const valid = verdict();
  await stageYard(yardStage(first, 1001));
  await expect(close(valid, startedAt, 1100)).rejects.toThrow();
  await stageYard(yardStage(second, 32));

  for (const invalid of [
    { ...valid, observedVins: [] },
    { ...valid, preserved: [...valid.preserved, { code: first.code, reason: "wrong" }] },
    { ...valid, accounting: { ...valid.accounting, recordsExcluded: 263 } },
    { ...valid, perYard: valid.perYard.slice(1) },
  ])
    await expect(close(invalid, startedAt, 1100)).rejects.toThrow();
  await expect(stageYard(yardStage(first, 1001))).rejects.toThrow();
  expect(archive.files.size).toBe(3);
});

test("splits large normalized pages by encoded bytes and fails one oversized listing before writing", async () => {
  const archive = inMemory();
  const { stageYard } = hollanderPublication(winner, archive);
  const stage = yardStage(first, 5);
  const destination = first.websiteUrl + "x".repeat(500_000);

  const vehicles = stage.vehicles.map((v) => ({
    ...v,
    detailsUrl: destination,
    partsUrl: destination,
  }));

  await stageYard({ ...stage, vehicles });
  const sizes = [...archive.files.values()].map((b) => b.byteLength);
  expect(sizes).toHaveLength(2);
  expect(sizes.every((bytes) => bytes <= 4 * 1024 * 1024)).toBe(true);
  const next = yardStage(second, 1);
  await expect(
    stageYard({
      ...next,
      vehicles: next.vehicles.map((v) => ({ ...v, detailsUrl: "x".repeat(4 * 1024 * 1024) })),
    }),
  ).rejects.toThrow("4 MiB");
  expect(archive.files.size).toBe(2);
});
