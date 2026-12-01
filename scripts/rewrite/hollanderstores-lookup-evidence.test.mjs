import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  auditUsedMakes,
  readDecodeReceipt,
} from "./hollanderstores-lookup-evidence.mjs";

const one = "1HGCM82633A004352";
const two = "1HGCM82633A004353";
const url = "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
const bytes = Buffer.from(
  JSON.stringify({
    Count: 2,
    Results: [
      { VIN: one, ErrorCode: "0", Make: " HONDA " },
      { VIN: two, ErrorCode: "6", Make: "Unknown" },
    ],
  }),
);
const receipt = {
  url,
  method: "POST",
  status: 200,
  body: new URLSearchParams({
    format: "json",
    data: one + ";" + two,
  }).toString(),
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};

test("native decode response needs the original origin, bytes and batch identities", () => {
  assert.deepEqual(
    [...readDecodeReceipt(receipt, bytes).values],
    [
      [one, "HONDA"],
      [two, null],
    ],
  );
  for (const bad of [
    { ...receipt, method: "GET" },
    { ...receipt, sha256: "0".repeat(64) },
    { ...receipt, body: "format=json&data=" + one },
    { ...receipt, finalUrl: "https://other.invalid/" },
  ]) {
    assert.throws(() => readDecodeReceipt(bad, bytes));
  }
});

test("separates raw replies, frozen audit values, absent values and actual disagreements", () => {
  const captures = {
    batches: 1,
    batchesWithMembership: 1,
    rows: 2,
    bytes: bytes.length,
    records: new Map([
      [one, new Set(["HONDA"])],
      [two, new Set([null, "FORD"])],
    ]),
  };
  const report = auditUsedMakes(
    { [one]: "HONDA", [two]: null, third: null, fourth: "FORD" },
    { third: { Make: "UNKNOWN" }, [two]: { Make: "UNKNOWN" } },
    captures,
  );
  assert.deepEqual(
    [
      report.rawMatched,
      report.normalizedAuditOnly,
      report.missing,
      report.conflicts,
    ],
    [1, 1, 1, 1],
  );
});
