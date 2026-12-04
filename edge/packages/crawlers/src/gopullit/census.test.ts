import { expect, test } from "bun:test";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { replayGopullit } from "./census.ts";

const sha = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");

const row = {
  id: 1,
  title: "GPI10",
  created_at: "2026-12-01",
  year: "2012",
  make: "HONDA",
  model: "Accord",
  vin: "1HGCP2F79CA059766",
  yardCity: "JACKSONVILLE ",
  yardState: "fl",
  yardDate: "08/17/26",
  location: "107",
  gallery: [{ full: "https://gopullit.com/car.jpg" }],
};

const own = sha(JSON.stringify([[JSON.stringify([row.vin, "GPI-JAX"])], []]));
const none = sha("[[],[]]");

function fixture() {
  const bodies = [
    Array.from({ length: 10 }, () => row),
    [
      { ...row, location: "99" },
      { id: 2, title: "pending", created_at: "2026-12-02" },
    ],
    [],
  ].map((rows) => new TextEncoder().encode(JSON.stringify(rows)));

  const [first, second, third] = bodies.map((body, i) => ({
    page: i + 1,
    bytes: body.length,
    sha256: sha(body),
  }));

  const chunks = [
    { snapshotSha256: own, responses: [first] },
    { snapshotSha256: own, responses: [second, third] },
  ];

  const manifest = { processed: 12, skipped: 1, pages: 2, accepted: 1, chunks };
  const read = ({ page }: { page: number }) => Effect.succeed(bodies[page - 1] ?? new Uint8Array());

  return { read, manifest, first, second, third };
}

test("replays winning pages, retains the first VIN and corroborates chunk membership", async () => {
  const { manifest, read } = fixture();
  const out = await Effect.runPromise(replayGopullit(JSON.stringify(manifest), read));
  expect(out.vehicles).toHaveLength(1);
  expect(out.vehicles[0]).toMatchObject({
    vin: row.vin,
    make: "Honda",
    locationCode: "GPI-JAX",
    row: "107",
    availableDate: "2026-08-17T00:00:00.000Z",
    imageUrl: "https://gopullit.com/car.jpg",
  });
  expect(out.processed).toBe(12);
  expect(out.skipped).toBe(1);
  expect(out.emitted).toBe(2);
  expect(out.duplicateRecords).toBe(10);
});

test("verifies an empty checkpoint after a full last data page", async () => {
  const { first } = fixture();
  const body = new TextEncoder().encode(JSON.stringify(Array.from({ length: 10 }, () => row)));
  const empty = new TextEncoder().encode("[]");

  const chunks = [
    { snapshotSha256: own, responses: [first] },
    { snapshotSha256: none, responses: [{ page: 2, bytes: 2, sha256: sha(empty) }] },
  ];

  const out = await Effect.runPromise(
    replayGopullit(
      JSON.stringify({ chunks, processed: 10, skipped: 0, accepted: 1, pages: 1 }),
      ({ page }) => Effect.succeed(page === 1 ? body : empty),
    ),
  );

  expect(out.duplicateRecords).toBe(9);
});

test("rejects missing or reordered pages, wrong digests and incorrect ledger counts", async () => {
  const { manifest, read, first, third } = fixture();

  for (const changed of [
    { ...manifest, accepted: 2 },
    { ...manifest, chunks: [{ responses: [first, third], snapshotSha256: own }] },
    { ...manifest, chunks: [{ responses: [first], snapshotSha256: none }] },
    {
      ...manifest,
      chunks: [{ responses: [{ page: 1, sha256: none, bytes: 2 }], snapshotSha256: own }],
    },
    { ...manifest, chunks: [{ responses: [first], snapshotSha256: own }] },
  ]) {
    expect((await Effect.runPromiseExit(replayGopullit(JSON.stringify(changed), read)))._tag).toBe(
      "Failure",
    );
  }
});

test("holds an unknown yard, a malformed catalog, and an excessive incomplete queue", async () => {
  for (const rows of [
    [{ ...row, yardCity: "unknown" }],
    [{ id: "unparsed" }],
    [row, { id: 2, title: "pending", created_at: "2026-12-02" }],
  ]) {
    const bytes = new TextEncoder().encode(JSON.stringify(rows));

    const manifest = {
      pages: 1,
      processed: rows.length,
      skipped: rows.length - 1,
      accepted: 1,
      chunks: [
        { snapshotSha256: own, responses: [{ page: 1, bytes: bytes.length, sha256: sha(bytes) }] },
      ],
    };

    expect(
      (
        await Effect.runPromiseExit(
          replayGopullit(JSON.stringify(manifest), () => Effect.succeed(bytes)),
        )
      )._tag,
    ).toBe("Failure");
  }
});
