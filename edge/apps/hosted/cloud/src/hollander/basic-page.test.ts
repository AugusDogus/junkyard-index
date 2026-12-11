import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";
import {
  loadBasicPage,
  CardInput,
  basicPageKey,
  basicPageReceipt,
  verifyBasicObject,
} from "./basic-page.ts";

const input: CardInput = {
  yard: "strickerauto",
  sentAt: Date.parse("2026-12-01T08:00:00Z"),
  day: "2026-11-30",
  runId: "9fd03bbe-884b-4b41-acd3-9247bd021b8c",
  phase: "opening",
  attemptId: "afa4f909-0c50-422f-932c-73b19508de40",
  sha256: "a".repeat(64),
  bytes: 17,
};

const row = {
  displayYear: "'17",
  make: "Ford",
  model: "Focus",
  vin: "00000000200000001",
  stock: "X",
  url: "https://strickerauto.hollanderstores.com/VehicleDealerShowParts/2364/31",
  imageUrl: null,
};

const page = { yard: "strickerauto", total: 1, rows: [row] } as const;
const valid = new TextEncoder().encode(JSON.stringify(page));

function pinned(bytes = valid) {
  const sha256 = digestBytes(bytes);

  return {
    key: basicPageKey(input),
    sha256,
    bytes: bytes.byteLength,
  };
}

function normalized(bytes = valid, receipt = pinned(bytes)) {
  const checksum = new Uint8Array(Buffer.from(receipt.sha256, "hex"));

  const object = {
    key: receipt.key,
    size: receipt.bytes,
    checksums: { sha256: checksum.buffer },
    arrayBuffer: async () => bytes.buffer,
  };

  return {
    raw: Effect.succeed({ get: async (key: string) => (key === receipt.key ? object : null) }),
  };
}

test("loads only verified complete normalized rows from the exact raw attempt", async () => {
  const receipt = pinned();
  expect(await Effect.runPromise(loadBasicPage(normalized(), input, receipt))).toEqual(page);
  expect(receipt.key).toContain(input.attemptId + "/" + input.sha256 + ".page.json");
  await expect(
    Effect.runPromise(loadBasicPage(normalized(), { ...input, phase: "closing" }, receipt)),
  ).rejects.toThrow();
  await expect(
    Effect.runPromise(loadBasicPage(normalized(), input, { ...receipt, sha256: "0".repeat(64) })),
  ).rejects.toThrow();
  const wrong = new Uint8Array(valid.length);
  await expect(
    Effect.runPromise(loadBasicPage(normalized(wrong, receipt), input, receipt)),
  ).rejects.toThrow();
});

test("checks native response status, MIME, decimal length and digest before an immutable write", () => {
  const receipt = pinned();

  const headers = new Headers({
    "content-type": "application/json",
    "content-length": String(valid.length),
    "x-page-bytes": String(valid.length),
    "x-page-sha256": receipt.sha256,
  });

  expect(basicPageReceipt(input, 200, headers)).toEqual(receipt);
  expect(() => basicPageReceipt(input, 503, headers)).toThrow();

  for (const [name, value] of [
    ["x-page-bytes", "01"],
    ["x-page-bytes", "52428801"],
    ["content-length", String(valid.length + 1)],
    ["x-page-sha256", "x".repeat(64)],
    ["content-type", "text/html"],
    ["content-range", "bytes 0-2/3"],
    ["content-encoding", "gzip"],
  ] as const) {
    const changed = new Headers(headers);
    changed.set(name, value);
    expect(() => basicPageReceipt(input, 200, changed)).toThrow();
  }

  expect(() => verifyBasicObject(null, receipt)).toThrow();
  expect(() =>
    verifyBasicObject({ key: receipt.key, size: receipt.bytes, checksums: {} }, receipt),
  ).toThrow();
});

test("schema and canonical Hollander validator reject malformed, foreign and duplicate normalized pages", async () => {
  for (const body of [
    { ...page, yard: "other" },
    { ...page, extra: true },
    { ...page, total: 2 },
    { ...page, rows: [{ ...row, url: "https://example.com/" }] },
    { ...page, rows: [{ ...row, stock: 123 }] },
    { ...page, total: 2, rows: [row, row] },
  ]) {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    await expect(
      Effect.runPromise(loadBasicPage(normalized(bytes), input, pinned(bytes))),
    ).rejects.toThrow();
  }

  expect(Schema.is(CardInput)({ ...input, runId: "../../other" })).toBe(false);
  expect(Schema.is(CardInput)({ ...input, phase: "retry" })).toBe(false);
  expect(Schema.is(CardInput)({ ...input, yard: "rowlanut" })).toBe(false);
  expect(Schema.is(CardInput)({ ...input, yard: "flap", bytes: 40 * 1024 * 1024 + 1 })).toBe(false);
});
