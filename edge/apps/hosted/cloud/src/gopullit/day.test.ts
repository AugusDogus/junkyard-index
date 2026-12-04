import { expect, test } from "bun:test";
import { Effect, type Schema } from "effect";
import { sha256 } from "../native-archive/body.ts";
import { prepareGopullitDay } from "./day.ts";

const encode = (input: Schema.Json) => new TextEncoder().encode(JSON.stringify(input));

const row = {
  id: 1,
  title: "GPI1",
  created_at: "2026-11-02",
  location: "01",
  make: "BMW",
  model: "Z4",
  vin: "TESTVIN",
  year: "2007",
  yardCity: "Jacksonville",
  yardState: "FL",
  yardDate: "11/01/26",
  gallery: [],
};

const startedAt = Date.parse("2026-11-02T07:00:00Z");
const completedAt = startedAt + 800;

// Captured with the original vehicle transformer and ordinary yard projection on fixed input.
const yards = Object.entries({
  "GPI-ATL-EAST": "cd9040badb0539a3cb473623e4140289ba8c850e7d69605b51164fe9bd9dcf93",
  "GPI-GAINESVILLE": "7574c88f7a09cf20396a200fa8f1f22db98f3fa5cd2fd539678b94eff8ad8838",
  "GPI-JAX": "094a0ffeef55c87f5605be3de7a10df9dc77cb7d47a1a61957681010a51aec65",
  "GPI-TALLAHASSEE": "b9371f250772f8114cf04e32c0c4952fe689880c3d1590ac1de13379490da927",
}).map(([code, metadataSha256]) => ({
  code,
  metadataSha256,
  updatedAt: completedAt,
  accepted: code === "GPI-JAX" ? 1 : 0,
  donorsSha256:
    code === "GPI-JAX"
      ? "046714468558fe30a119d4621bd05eb393515ee1584dd7cdb2c652ae9c008ad5"
      : sha256("[]"),
}));

const accepted = {
  source: "gopullit",
  day: "2026-11-02",
  runId: "00000001-0000-4000-8000-000000000001",
  priorRunId: "00000000-0000-4000-8000-000000000000",
  workflowRunId: "wrun_fixture",
  deployment: "dpl_fixture",
  revision: "e".repeat(40),
  status: "success",
  acceptanceStatus: "accepted",
  inventoryOutcome: "published",
  publicationSequence: 1,
  priorClosureSha256: "b".repeat(64),
  startedAt,
  completedAt,
  commitStartedAt: startedAt + 900,
  publishedAt: startedAt + 1000,
  pages: 1,
  recordsProcessed: 2,
  recordsSkipped: 0,
  vehiclesProcessed: 1,
  unique: 1,
  duplicates: 0,
  rejected: 0,
  yards,
};

function prepare(a = accepted, first = row) {
  const body = encode([first, row]);
  const membership = sha256(JSON.stringify([[JSON.stringify([row.vin, "GPI-JAX"])], []]));

  const manifest = encode({
    pages: 1,
    processed: 2,
    skipped: 0,
    accepted: 1,
    chunks: [
      {
        snapshotSha256: membership,
        responses: [{ page: 1, bytes: body.length, sha256: sha256(body) }],
      },
    ],
  });

  const acceptance = encode({ ...a, manifestSha256: sha256(manifest) });

  return prepareGopullitDay(sha256(acceptance), acceptance, manifest, () => Effect.succeed(body));
}

test("stages all four yards and separates a catalog duplicate from durable processing", async () => {
  const day = await Effect.runPromise(prepare());
  expect(day.parts.map((p) => [p.raw, p.processed, p.vehicles.length, p.yards.length])).toEqual([
    [1, 1, 1, 4],
    [1, 0, 0, 0],
  ]);
});

test("checks the original winner's row and yard metadata even when membership agrees", async () => {
  expect((await Effect.runPromiseExit(prepare(accepted, { ...row, location: "99" })))._tag).toBe(
    "Failure",
  );
  const altered = yards.map((y) => ({ ...y, updatedAt: y.updatedAt + 1 }));
  expect((await Effect.runPromiseExit(prepare({ ...accepted, yards: altered })))._tag).toBe(
    "Failure",
  );
});

test("refuses an incomplete roster and raw catalog counts substituted for accepted counts", async () => {
  for (const a of [
    { ...accepted, yards: yards.slice(1) },
    { ...accepted, vehiclesProcessed: 2, duplicates: 1 },
  ])
    expect((await Effect.runPromiseExit(prepare(a)))._tag).toBe("Failure");
});
