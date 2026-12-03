import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { replayTruckArchive, TruckRelease } from "./archive.ts";
import { CSTRUCK_RANGES, CSTRUCK_STORE, cstruckRangeUrl } from "./cstruck-yard.ts";
import { InvalidTruckCensus } from "./failure.ts";
import { DUTCHERS_SCOPE, DUTCHERS_STORE, dutchersCatalogUrl } from "./dutchers-yard.ts";
import { HTP_SUPPLIERS, htpCatalogUrl, htpStoreUrl } from "./marketplace-yards.ts";

function saved(source: string) {
  return gunzipSync(
    readFileSync(
      new URL(
        "../../../../../src/server/ingestion/" + source + "-test-fixtures/native.json.gz",
        import.meta.url,
      ),
    ),
  ).toString("utf8");
}

const fixture = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)(saved("cstruck"));

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const day = "2026-11-19";
const startedAt = Date.parse(day + "T08:00:00Z");
const runId = "00000000-0000-4000-8000-000000000001";

function setup() {
  const controls = [
    { key: "store-opening", target: CSTRUCK_STORE },
    ...["opening", "closing"].flatMap((phase) => [
      ...CSTRUCK_RANGES.map((range) => ({
        key: `${phase}-${range[0]}-${range[1]}`,
        target: cstruckRangeUrl(range),
      })),
      ...[1, 2, 3].map((page) => ({
        key: `unfiltered-${page}`,
        target: cstruckRangeUrl({ page }),
      })),
    ]),
    { key: "store-closing", target: CSTRUCK_STORE },
  ];

  return archiveFixture(
    "cstruck",
    controls,
    (key) => fixture[key],
    {
      accepted: 59,
      processed: 64,
      rejected: 5,
      duplicates: 0,
    },
    "c985f9a51aafad9c4a6443ae8827d1649051039cbb320dd3c5c216d823ff512f",
  );
}

function archiveFixture(
  source: typeof TruckRelease.Type.source,
  controls: readonly { key: string; target: string }[],
  read: (key: string) => string | undefined,
  expected: { accepted: number; processed: number; rejected: number; duplicates: number },
  snapshotSha256: string,
) {
  const bodies = new Map<string, Uint8Array>();

  const responses = controls.map(({ key, target }, i) => {
    const raw = read(key);

    if (raw === undefined) throw new Error("Missing saved truck fixture " + key);
    const body = new TextEncoder().encode(raw);
    const sha256 = sha(body);
    bodies.set(sha256, body);
    const sentAt = startedAt + 1_000 + i * 5_000;

    return {
      target,
      status: 200,
      sentAt,
      receivedAt: sentAt + 10,
      finishedAt: sentAt + 100,
      bytes: body.length,
      sha256,
    };
  });

  const completedAt = startedAt + 10_000 + controls.length * 5_000;

  return {
    bodies,
    manifest: {
      source,
      day,
      runId,
      startedAt,
      sourceStartedAt: startedAt,
      completedAt,
      ordinaryClock: { commitStartedAt: completedAt, publishedAt: completedAt + 10_000 },
      winningCheckpoint: {
        startSha256: sha("fixture start"),
        terminalSha256: sha("fixture terminal"),
        snapshotSha256,
      },
      expected,
      responses,
    },
  };
}

function replay({ manifest, bodies }: ReturnType<typeof setup>) {
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));

  const release = Schema.decodeUnknownSync(TruckRelease)({
    source: manifest.source,
    day,
    runId,
    closureSha256: sha(bytes),
  });

  return Effect.runPromise(
    replayTruckArchive(release, bytes, (hash) => {
      const value = bodies.get(hash);

      return value
        ? Effect.succeed(value)
        : Effect.fail(new InvalidTruckCensus({ message: "Fixture body absent" }));
    }),
  );
}

test("replays the complete 16-document C&S census against the incumbent terminal digest", async () => {
  const result = await replay(setup());

  expect(result.pages).toBe(16);
  expect(result.vehicles).toHaveLength(59);
  expect(result.yards.map(({ code }) => code)).toEqual(["pukwana"]);
  expect(result.observedVins.toSorted()).toEqual([
    "1HSHXAHR8SJ049429",
    "1TTE5320641074484",
    "3C63RRGL9LG210160",
  ]);
  expect(result.accounting).toEqual({
    recordsProcessed: 64,
    recordsRejected: 5,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
});

test("rejects missing closing controls, reordered targets and altered bodies", async () => {
  const missing = setup();
  missing.manifest.responses.pop();
  await expect(replay(missing)).rejects.toThrow(/request and clocks/);

  const reordered = setup();
  reordered.manifest.responses.reverse();
  await expect(replay(reordered)).rejects.toThrow(/request and clocks/);

  const altered = setup();
  const [first] = altered.manifest.responses;

  if (!first) throw new Error("Missing fixture receipts");
  altered.bodies.set(first.sha256, new Uint8Array([0]));
  await expect(replay(altered)).rejects.toThrow(/size or digest/);
});

test("replays both Dutcher dual-sort passes and closing owner pages", async () => {
  const bodies = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
    saved("dutchers"),
  );

  const targets = [
    DUTCHERS_SCOPE,
    DUTCHERS_STORE,
    ...[1, 2].flatMap(() =>
      (["DESC", "ASC"] as const).flatMap((direction) =>
        Array.from({ length: 24 }, (_, index) => dutchersCatalogUrl(direction, index + 1)),
      ),
    ),
    DUTCHERS_STORE,
    DUTCHERS_SCOPE,
  ];

  const archived = archiveFixture(
    "dutchers",
    targets.map((target, index) => ({ key: String(index), target })),
    (key) => bodies[Number(key)],
    { accepted: 579, processed: 587, rejected: 7, duplicates: 1 },
    "2b3dda29098b91cb06e9b97d145232a602d8ed5c0b136f67794dc13184cbbb6d",
  );

  const result = await replay(archived);
  expect([result.pages, result.vehicles.length, result.presence.length]).toEqual([100, 579, 4]);
  expect(result.yards.map(({ code }) => code)).toEqual(["morrisville-heavy"]);
});

test("replays every configured marketplace store with its own accepted and observed inventory", async () => {
  const savedBodies = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        chunks: Schema.Array(Schema.String),
        pages: Schema.Record(Schema.String, Schema.Array(Schema.Natural)),
      }),
    ),
  )(saved("heavytruckparts"));

  const controls = HTP_SUPPLIERS.flatMap((supplier) => {
    const target = htpStoreUrl(supplier);

    const pages = (["DESC", "ASC"] as const).flatMap((direction) =>
      Array.from({ length: 80 }, (_, index) => {
        const page = index + 1;

        return {
          key: supplier.code + "-" + direction.toLowerCase() + "-" + page,
          target: htpCatalogUrl(supplier, direction, page),
        };
      }).filter(({ key }) => savedBodies.pages[key] !== undefined),
    );

    return [
      { key: supplier.code + "-store", target },
      ...pages,
      { key: supplier.code + "-store-closing", target },
    ];
  });

  const read = (key: string) => {
    const parts = savedBodies.pages[key];

    if (!parts) return undefined;

    return Buffer.concat(
      parts.map((index) => {
        const chunk = savedBodies.chunks[index];

        if (chunk === undefined) throw Error("Truck fixture references a missing line.");

        return Buffer.from(chunk, "base64");
      }),
    ).toString("utf8");
  };

  const archived = archiveFixture(
    "heavytruckparts",
    controls,
    read,
    { accepted: 834, processed: 865, rejected: 20, duplicates: 11 },
    "fe392c0176c917581586a3e6a2f089fc5d464f8c3fb368a3fa890e7e1c52f476",
  );

  const result = await replay(archived);

  expect([
    result.pages,
    result.vehicles.length,
    result.yards.length,
    result.presence.length,
  ]).toEqual([104, 834, 5, 4]);
  expect(result.accounting.recordsExcluded).toBe(256);
});
