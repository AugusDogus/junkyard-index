import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { replayVinplusArchive, summarizeVinplusCensus } from "./archive.ts";
import { VINPLUS_TENANTS } from "./roster.ts";

const fixtures = new URL(
  "../../../../../src/server/ingestion/vinplus-test-fixtures/",
  import.meta.url,
);

const bodyList = Schema.Array(Schema.String);

const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");

function readFixture(name: string) {
  return gunzipSync(readFileSync(new URL(name + ".json.gz", fixtures))).toString("utf8");
}

// Killeen's fixture closing controls repeat captured opening bodies. The other six are captured.
function fixtureRows() {
  return [
    ...Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(bodyList)))(
      readFixture("census"),
    ),
    Schema.decodeUnknownSync(Schema.fromJsonString(bodyList))(readFixture("indy")),
  ];
}

const scope = sha(JSON.stringify(VINPLUS_TENANTS));

function replay(
  yards: ReturnType<typeof fixtureRows>,
  previousAcceptedCount: number | null = null,
) {
  const cursor = { source: "vinplus", version: 1, phase: "complete", scope, yards };
  const checksum = sha(JSON.stringify(cursor));
  const raw = JSON.stringify({ ...cursor, checksum });

  return Effect.runPromise(
    replayVinplusArchive(
      {
        archiveDigest: sha(raw),
        startedAt: Date.parse("2026-11-19T00:00:00Z"),
        previousAcceptedCount,
      },
      raw,
    ),
  );
}

test("replays the complete seven-yard VinPlus qualification archive", async () => {
  const result = await replay(fixtureRows());

  expect(summarizeVinplusCensus(result)).toMatchObject({
    controls: 1077,
    accepted: 7621,
    yards: [
      { code: "pocatello", accepted: 710 },
      { code: "ryans", accepted: 1406 },
      { code: "sterling-heights", accepted: 1082 },
      { code: "hinesville", accepted: 464 },
      { code: "killeen", accepted: 1558 },
      { code: "lubbock", accepted: 1085 },
      { code: "indianapolis", accepted: 1316 },
    ],
    recordsProcessed: 7722,
    recordsRejected: 101,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  expect(
    result.warnings.some((warning) => warning.includes("6 unreachable advertised vehicles")),
  ).toBe(true);
});

test("rejects rehashed archives with missing closing controls or added responses", async () => {
  const rows = fixtureRows();
  const first = rows[0];

  if (!first) throw new Error("Missing VinPlus test fixture for Pocatello.");

  await expect(replay([first.slice(0, -1), ...rows.slice(1)])).rejects.toThrow(
    "archive ended before the required native control",
  );
  await expect(replay([[...first, "<html>"], ...rows.slice(1)])).rejects.toThrow(
    "additional responses after terminal controls",
  );
});

test("rejects a complete census below its previous accepted count floor", async () => {
  await expect(replay(fixtureRows(), 15_244)).rejects.toThrow("drift limit");
});
