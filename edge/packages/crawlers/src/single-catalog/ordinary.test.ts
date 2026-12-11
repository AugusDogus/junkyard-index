import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { armyTestPage, armyTestRecord, armyTestRow } from "../army/catalog.test-support.ts";
import { armySnapshot } from "../army/snapshot.ts";
import { partsGaloreSnapshot } from "../partsgalore/snapshot.ts";
import { InvalidSingleCatalog, replaySingleCatalogOrdinary } from "./ordinary.ts";
import { singleCatalogSources } from "./source.ts";

const fixture = await Bun.file(
  new URL("../../../../../src/server/ingestion/fixtures/partsgalore-catalog.html", import.meta.url),
).text();

const encode = (x: string) => new TextEncoder().encode(x);
const sha = (raw: Uint8Array | string) => createHash("sha256").update(raw).digest("hex");

test("keeps the original Parts Galore identifiers, date, row and buyer links", () => {
  expect(partsGaloreSnapshot(fixture)).toMatchObject({
    yard: { code: "PG-DETROIT", state: "MI", lat: 42.448375, lng: -83.00895 },
    observedVins: [],
    accounting: { processed: 2, rejected: 0, duplicates: 0 },
    vehicles: [
      {
        vin: "3N69R9M338069",
        make: "Oldsmobile",
        year: 1979,
        row: "101",
        availableDate: "2026-07-31T00:00:00.000Z",
        detailsUrl: null,
        imageUrl: null,
      },
      {
        vin: "2C4RC1CG6ER328677",
        model: "Town & Country",
        year: 2014,
        row: "39",
        availableDate: "2026-08-18T00:00:00.000Z",
      },
    ],
  });
  expect(() => partsGaloreSnapshot(fixture.replace("</table>", ""))).toThrow("unclosed inventory");
  expect(() => partsGaloreSnapshot(fixture + fixture)).toThrow("exactly one");
});

test("preserves rejected valid Army VINs and refuses contradictory observed identity", () => {
  const incomplete = armyTestRow({
    ...armyTestRecord,
    id: "9",
    vin: "1HGCM82633A004352",
    stock: "1234",
    model: "Unknown",
  });

  const rows = Array.from({ length: 10 }, (_, i) =>
    armyTestRow({
      ...armyTestRecord,
      id: String(100 + i),
      stock: String(1000 + i),
      vin: "1HGCM82633A" + String(i).padStart(6, "0"),
    }),
  ).join("");

  const snapshot = armySnapshot(armyTestPage(rows + incomplete));

  expect(snapshot).toMatchObject({
    yard: { code: "lima", state: "OH" },
    observedVins: ["1HGCM82633A004352"],
    accounting: { processed: 11, rejected: 1, duplicates: 0 },
  });
  expect(armySnapshot(armyTestPage()).vehicles[0]).toMatchObject({
    stockNumber: "000000003739",
    vin: armyTestRecord.vin,
    availableDate: null,
  });
  expect(() =>
    armySnapshot(armyTestPage(rows + armyTestRow({ ...armyTestRecord, id: "8", stock: "1001" }))),
  ).toThrow("contradictory");
  expect(() =>
    armySnapshot(armyTestPage().replace('data-pagination="false"', 'data-pagination="true"')),
  ).toThrow("pagination");
});

const partsBody = fixture.replace(
  "</tbody>",
  Array.from(
    { length: 1048 },
    (_, i) =>
      `<tr><td>2014</td><td>Chrysler</td><td>Town &amp; Country</td><td>2C4RC1CG6ER${String(i).padStart(6, "0")}</td><td></td><td>2026-11-30</td><td>39</td></tr>`,
  ).join("") + "</tbody>",
);

test("requires an exact sealed body and independently supplied ordinary membership", async () => {
  const text = partsBody;
  const raw = encode(text);
  const bodyHash = sha(raw);
  const startedAt = Date.parse("2026-12-01T15:00:00Z");

  const scope = {
    source: "partsgalore",
    day: "2026-12-01",
    legacyRunId: "10000000-0000-4000-8000-000000000001",
  } as const;

  const candidates = [
    "3N69R9M338069",
    "2C4RC1CG6ER328677",
    ...Array.from({ length: 1048 }, (_, i) => "2C4RC1CG6ER" + String(i).padStart(6, "0")),
  ];

  const membership = candidates.map((vin) => JSON.stringify([vin, "PG-DETROIT"])).sort();

  const manifest = {
    ...scope,
    sourceRunId: `${scope.legacyRunId}:${scope.source}`,
    startedAt,
    completedAt: startedAt + 3000,
    ordinaryClock: { commitStartedAt: startedAt + 3100, publishedAt: startedAt + 4000 },
    predecessor: {
      runId: "10000000-0000-4000-8000-000000000004",
      sourceRunId: `10000000-0000-4000-8000-000000000004:${scope.source}`,
      publishedAt: startedAt - 86_400_000,
      accepted: 1050,
    },
    document: {
      url: singleCatalogSources.partsgalore.url,
      status: 200,
      sentAt: startedAt + 1000,
      receivedAt: startedAt + 1500,
      finishedAt: startedAt + 2000,
      sha256: bodyHash,
      bytes: raw.length,
    },
    accepted: 1050,
    processed: 1050,
    rejected: 0,
    duplicates: 0,
    snapshotSha256: sha(JSON.stringify([membership, []])),
  };

  const replay = (
    value: Omit<typeof manifest, "document"> & {
      document: { url: string; status: number } & Omit<typeof manifest.document, "url" | "status">;
    },
    body = raw,
  ) => {
    const manifestBytes = encode(JSON.stringify(value));

    return Effect.runPromise(
      replaySingleCatalogOrdinary(
        {
          ...scope,
          candidateRunId: "10000000-0000-4000-8000-000000000002",
          manifestSha256: sha(manifestBytes),
        },
        manifestBytes,
        (path, size) =>
          path.endsWith(bodyHash) && size === raw.length
            ? Effect.succeed(body)
            : Effect.fail(new InvalidSingleCatalog({ message: "Unexpected test read" })),
      ),
    );
  };

  const result = await replay(manifest);

  expect(result.snapshot.vehicles.map(({ vin }) => vin)).toEqual(candidates);
  await expect(replay({ ...manifest, snapshotSha256: "1".repeat(64) })).rejects.toThrow(
    "membership",
  );
  await expect(
    replay({ ...manifest, document: { ...manifest.document, status: 206 } }),
  ).rejects.toThrow();
  await expect(
    replay({
      ...manifest,
      document: { ...manifest.document, url: manifest.document.url + "?page=2" },
    }),
  ).rejects.toThrow("approved source");
  await expect(replay(manifest, encode(text.replace("Chrysler", "CHRYSLER")))).rejects.toThrow(
    "physical response",
  );
});
