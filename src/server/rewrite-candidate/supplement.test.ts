import { expect, test } from "bun:test";
import { sha256 } from "../rewrite-receipts/storage";
import { sampleCommand, sampleHour, ready, vin } from "./fixtures";
import { envelope } from "./stage";
import { confirmSupplement } from "./supplement";

const version = "ced72539-0a83-4719-b30e-faabf4ce19a2";
const buyer = Buffer.from(JSON.stringify(sampleHour()));
const cmd = sampleCommand();
const page = {
  nbHits: 1,
  hits: [{ objectID: vin, source: "pyp" as const }],
  elapsedMs: 1,
};
const receipt = sha256(
  JSON.stringify(envelope(cmd, version, ready, ready, page)),
);
const slots = [receipt, ...Array.from({ length: 15 }, () => null)];
const measurement = {
  slot: 0,
  requestSha256: cmd.requestSha256,
  receiptSha256: receipt,
  challenge: cmd.challenge,
  startedAt: ready,
  finishedAt: ready,
  elapsedMs: 1,
  result: page,
};
const candidate = {
  hourIndex: 0,
  matchedPages: 1,
  unmatchedOrPartialPages: 0,
  scanLimit: 2,
  workerRequestLimit: 16,
  grantIdentity: "unverified",
  observedInventoryGeneration: "unverified",
  gatedDays: 0,
  status: "candidate-checkpoint-stable",
  before: null,
  after: null,
  comparisons: [],
  unavailable: [],
};
const witness = {
  version: 1,
  windowStart: cmd.windowStart,
  index: 0,
  buyerSha256: cmd.buyerSha256,
  workerVersion: version,
  archivedAt: ready,
  startedAt: ready,
  finishedAt: ready,
  delayFromHourCloseMs: 720000,
  crossedNextHourClose: false,
  readerSurface: {
    scoped: true,
    temporaryObjects: false,
    largeObjectCreation: false,
    notification: false,
  },
  measured: [measurement],
  candidate,
};
const verifies = (
  w: unknown,
  digests: readonly (string | null)[] = slots,
  admitted = true,
) =>
  confirmSupplement(
    JSON.stringify(w),
    0,
    buyer,
    digests,
    version,
    ready,
    admitted,
  );
test("binds compact observer supplements to the sealed buyer, time, Worker, and exact completed slots", () => {
  expect(verifies(witness)).toBe(true);
  expect(verifies(witness, slots, false)).toBe(false);
  for (const update of [
    { buyerSha256: "b".repeat(64) },
    { workerVersion: "00000000-0000-0000-0000-000000000000" },
    { startedAt: ready - 1 },
    { archivedAt: ready - 1 },
    { finishedAt: ready + 1 },
    { delayFromHourCloseMs: 0 },
    { readerSurface: null },
    { readerSurface: { ...witness.readerSurface, scoped: false } },
    { measured: [measurement, measurement] },
    { measured: [{ ...measurement, challenge: "f".repeat(64) }] },
    { measured: [{ ...measurement, elapsedMs: 2 }] },
    { measured: [{ ...measurement, result: { ...page, nbHits: 2 } }] },
    {
      measured: [
        {
          ...measurement,
          result: { ...page, hits: [{ ...page.hits[0], secret: "unknown" }] },
        },
      ],
    },
    {
      candidate: {
        ...candidate,
        unavailable: [
          { record: 0, ordinal: 0, logRow: 0, reason: "private-raw-error" },
        ],
      },
    },
  ]) {
    expect(verifies({ ...witness, ...update })).toBe(false);
  }
  expect(verifies(witness, [null])).toBe(false);
  expect(
    verifies({
      ...witness,
      measured: [],
      readerSurface: null,
      candidate: {
        ...candidate,
        status: "candidate-unavailable",
        unavailable: [
          { record: 0, ordinal: 0, logRow: 0, reason: "worker-unavailable" },
        ],
      },
    }),
  ).toBe(true);
});
