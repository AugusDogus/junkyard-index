import { expect, test } from "bun:test";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";
import { Effect, type Schema } from "effect";
import type { CensusPlan } from "../publication/contracts.ts";
import { readHollanderWitness } from "./publication-witness.ts";

const sha = "a".repeat(64);
const start = Date.parse("2026-08-11T07:00:00Z");

const identity = {
  source: "hollanderstores",
  day: "2026-08-11",
  runId: "ordinary",
  closureSha256: sha,
} as const;

const plan: CensusPlan = {
  ...identity,
  startedAt: start,
  ordinaryClock: { commitStartedAt: start + 10, publishedAt: start + 20 },
  priorAccepted: 1,
  parts: [sha],
  yards: [{ code: "yard", disposition: "accepted" }],
  expected: { raw: 1, processed: 1, rejected: 0, unique: 1 },
};

const yard = { code: "yard", name: "Yard", lng: null, updatedAt: start + 1, inventoryUrl: null };

const witness = {
  ...identity,
  predecessor: { runId: "previous", digest: sha, vehicles: sha, departures: sha, yards: sha },
  decoders: [],
  yards: [yard],
  departures: [],
};

function check(value: Schema.Json, pin?: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));

  return Effect.runPromise(
    readHollanderWitness({ ...plan, hollanderWitnessSha256: pin ?? digestBytes(bytes) }, bytes),
  );
}

test("binds historical rows to their original bytes, run and accepted yard roster", async () => {
  expect(await check(witness)).toEqual(witness);
  await expect(check(witness, "0".repeat(64))).rejects.toThrow("pinned archive");

  for (const mismatch of [
    { day: "2026-08-12" },
    { runId: "other" },
    { closureSha256: "0".repeat(64) },
    { yards: [] },
    { yards: [yard, yard] },
    { yards: [{ ...yard, code: "other" }] },
    { departures: [{ vin: "A", recordedAt: start - 1 }] },
  ]) {
    await expect(check({ ...witness, ...mismatch })).rejects.toThrow("ordinary publication");
  }
});
