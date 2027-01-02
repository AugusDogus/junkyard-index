import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { BIGD_SOURCE } from "./bigd.ts";

const DAY: IngestionDay = "2026-12-27";

const BigdNativeFixtureSchema = Schema.Struct({
  opening: Schema.String,
  closing: Schema.String,
  contact: Schema.String,
  closingContact: Schema.String,
});

const decodeFixture = Schema.decodeUnknownSync(Schema.fromJsonString(BigdNativeFixtureSchema));

const bigdNative = decodeFixture(
  gunzipSync(
    readFileSync(
      resolve(
        import.meta.dir,
        "../../../../../src/server/ingestion/bigd-test-fixtures/native.json.gz",
      ),
    ),
  ).toString("utf8"),
);

function makePage(
  url: string,
  bodyText: string,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "bigd",
      day: DAY,
      runId: "bigd-fixture-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      },
    },
    bodyText,
  };
}

function makeRecording(opts?: {
  readonly bootstrapStatus?: number;
  readonly bootstrapHeaders?: Readonly<Record<string, string>>;
  readonly contactHtml?: string;
  readonly contactHeaders?: Readonly<Record<string, string>>;
  readonly inventoryHtml?: string;
  readonly inventoryHeaders?: Readonly<Record<string, string>>;
}): RecordedRun {
  return {
    source: "bigd",
    day: DAY,
    runId: "bigd-fixture-test",
    pages: [
      makePage(
        "https://bigdsalvage.com/",
        "<html><body>Public session</body></html>",
        opts?.bootstrapStatus ?? 200,
        opts?.bootstrapHeaders,
      ),
      makePage(
        "https://bigdsalvage.com/contact/",
        opts?.contactHtml ?? bigdNative.contact,
        200,
        opts?.contactHeaders,
      ),
      makePage(
        "https://bigdsalvage.com/inventory/",
        opts?.inventoryHtml ?? bigdNative.opening,
        200,
        opts?.inventoryHeaders,
      ),
    ],
  };
}

describe("Big D unified-engine source", () => {
  test("replays the legacy Big D fixture with exact count, check-digit filtering, and field parity", async () => {
    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ bootstrapStatus: 403 }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.requestsServed).toBe(3);
    expect(result.finalOutcome.outcomes).toHaveLength(1);

    const outcome = result.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.yard.code).toBe("idaho-falls");
      expect(outcome.observedCount).toBe(288);
      expect(outcome.keptVehicles).toHaveLength(0);
    }

    expect(result.vehicles).toHaveLength(288);
    expect(result.rejectedDetails).toHaveLength(7);

    // Confirm check-digit failures in legacy fixture are rejected identically.
    const rejectedPartialVins = result.rejectedDetails.map((d) => d.context?.partialVin).sort();
    expect(rejectedPartialVins).toEqual([
      "1FAHP2FW3BG11034",
      "1G3AM47A5ER396936",
      "1G8CT1885F0125479",
      "1GNDT13S16256032",
      "1HGCM56346A00832",
      "1NXBR32E28Z96047",
      "3GNGK26G84G18821",
    ]);

    expect(result.vehicles[0]?.vehicle).toEqual({
      source: "bigd",
      vin: "5TBBT54178S460872",
      year: 2008,
      make: "Toyota",
      model: "TUNDRA",
      color: "White",
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: "idaho-falls",
      locationName: "Big D Pick & Pull",
      locationCity: "Idaho Falls",
      state: "Idaho",
      stateAbbr: "ID",
      lat: 43.525879698073,
      lng: -112.007922057112,
      section: null,
      row: "22",
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    // Closing snapshot replays identically to opening snapshot.
    const closingResult = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({
          contactHtml: bigdNative.closingContact,
          inventoryHtml: bigdNative.closing,
        }),
      }),
    );

    expect(closingResult.vehicles.map((e) => e.vehicle)).toEqual(
      result.vehicles.map((e) => e.vehicle),
    );
  });

  test("handles pre-1981 serials, nullable optional values, exact duplicates, and conflicting VINs", async () => {
    const pre1981Row =
      '<tr><td data-label="Year">1979</td><td data-label="Make">Ford</td><td data-label="Model">W8000</td><td data-label="VIN">W80DVEC8987</td><td data-label="Color">???</td><td data-label="Row">unknown</td><td data-label="Arrived">12/30/25</td></tr>';

    const dupRow =
      '<tr><td data-label="Year">2008</td><td data-label="Make">TOYOTA</td><td data-label="Model">TUNDRA</td><td data-label="VIN">5TBBT54178S460872</td><td data-label="Color">WHITE</td><td data-label="Row">22</td><td data-label="Arrived">12/30/25</td></tr>';

    const conflictRow =
      '<tr><td data-label="Year">2008</td><td data-label="Make">TOYOTA</td><td data-label="Model">CONFLICT</td><td data-label="VIN">5TBBT54178S460872</td><td data-label="Color">WHITE</td><td data-label="Row">22</td><td data-label="Arrived">12/30/25</td></tr>';

    const withPre1981AndDup = bigdNative.opening.replace(
      "<tbody>",
      `<tbody>${pre1981Row}${dupRow}`,
    );

    const dupRes = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ inventoryHtml: withPre1981AndDup }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dupRes.finalOutcome)).toBe(true);
    expect(dupRes.vehicles).toHaveLength(289);
    const oldFord = dupRes.vehicles.find((e) => e.vehicle.vin === "W80DVEC8987")?.vehicle;
    expect(oldFord).toMatchObject({
      vin: "W80DVEC8987",
      year: 1979,
      make: "Ford",
      model: "W8000",
      color: null,
      row: null,
    });

    const withConflict = bigdNative.opening.replace("<tbody>", `<tbody>${conflictRow}`);

    const conflictRes = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ inventoryHtml: withConflict }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(conflictRes.finalOutcome)).toBe(true);
    expect(conflictRes.vehicles).toHaveLength(287);
    expect(conflictRes.vehicles.some((e) => e.vehicle.vin === "5TBBT54178S460872")).toBe(false);
    expect(conflictRes.rejectedDetails).toHaveLength(9);
  });

  test("isolates malformed rows cleanly and holds the yard on truncated or altered tables", async () => {
    const malformedRow = "<tr><td>2020</td><td>FORD</td><td>F150</td></tr>";
    const oneMalformed = bigdNative.opening.replace("<tbody>", `<tbody>${malformedRow}`);

    const okRes = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ inventoryHtml: oneMalformed }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(okRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(okRes.finalOutcome)) {
      const outcome = okRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    expect(okRes.vehicles).toHaveLength(288);
    expect(okRes.rejectedDetails).toHaveLength(8);
    expect(okRes.rejectedDetails.some((d) => d.reason.includes("Malformed row"))).toBe(true);

    // >30% malformed rows must hold the yard via unsettled-share guard.
    const manyMalformed = bigdNative.opening.replace(
      "<tbody>",
      `<tbody>${malformedRow.repeat(150)}`,
    );

    const heldMalformed = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ inventoryHtml: manyMalformed }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(heldMalformed.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(heldMalformed.finalOutcome)) {
      const outcome = heldMalformed.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-slice-cap-exceeded");
      }
    }
  });

  test.each([
    [
      "truncated contact HTML",
      { contactHtml: bigdNative.contact.replace(/<\/html>/iu, "") },
      "unreadable-opening",
    ],
    [
      "truncated inventory HTML",
      { inventoryHtml: bigdNative.opening.replace(/<\/html>/iu, "") },
      "unreadable-opening",
    ],
    [
      "truncated table without closing tag",
      { inventoryHtml: bigdNative.opening.replace(/<\/table>/iu, "") },
      "unreadable-opening",
    ],
    [
      "renamed VIN header column",
      { inventoryHtml: bigdNative.opening.replace(">VIN</th>", ">Serial</th>") },
      "unreadable-opening",
    ],
    [
      "contact ownership changed",
      { contactHtml: bigdNative.contact.replace(/Big D Pick (?:&amp;|&#038;|&) Pull/gu, "Other") },
      "owner-or-config-changed",
    ],
    [
      "inventory ownership changed",
      {
        inventoryHtml: bigdNative.opening.replace(/Big D Pick (?:&amp;|&#038;|&) Pull/gu, "Other"),
      },
      "owner-or-config-changed",
    ],
    [
      "server-side pagination added",
      { inventoryHtml: bigdNative.opening.replace("bLengthChange: true", "serverSide: true") },
      "owner-or-config-changed",
    ],
    [
      "quoted serverSide pagination added",
      { inventoryHtml: bigdNative.opening.replace("bLengthChange: true", '"serverSide": true') },
      "owner-or-config-changed",
    ],
    [
      "legacy bServerSide pagination added",
      { inventoryHtml: bigdNative.opening.replace("bLengthChange: true", "bServerSide: true") },
      "owner-or-config-changed",
    ],
    [
      "unquoted ajax DataTables option added",
      { inventoryHtml: bigdNative.opening.replace("bLengthChange: true", 'ajax: "/x.json"') },
      "owner-or-config-changed",
    ],
    [
      "quoted ajax DataTables option added",
      { inventoryHtml: bigdNative.opening.replace("bLengthChange: true", '"ajax": "/x.json"') },
      "owner-or-config-changed",
    ],
    [
      "unquoted sAjaxSource DataTables option added",
      {
        inventoryHtml: bigdNative.opening.replace("bLengthChange: true", 'sAjaxSource: "/x.json"'),
      },
      "owner-or-config-changed",
    ],
    [
      "quoted sAjaxSource DataTables option added",
      {
        inventoryHtml: bigdNative.opening.replace(
          "bLengthChange: true",
          '"sAjaxSource": "/x.json"',
        ),
      },
      "owner-or-config-changed",
    ],
    [
      "rel=next pagination link added",
      {
        inventoryHtml: bigdNative.opening.replace(
          "</tbody>",
          '</tbody><tfoot><a rel="next" href="?page=2">Next</a></tfoot>',
        ),
      },
      "owner-or-config-changed",
    ],
    [
      "query-only pagination link added",
      {
        inventoryHtml: bigdNative.opening.replace(
          "</tbody>",
          '</tbody><tfoot><a href="?page=2">2</a></tfoot>',
        ),
      },
      "owner-or-config-changed",
    ],
    [
      "inventory query pagination link added",
      {
        inventoryHtml: bigdNative.opening.replace(
          "</tbody>",
          '</tbody><tfoot><a href="/inventory?page=2">2</a></tfoot>',
        ),
      },
      "owner-or-config-changed",
    ],
    [
      "below 96-vehicle floor",
      {
        inventoryHtml: bigdNative.opening.replace(
          /<tbody>[\s\S]*?<\/tbody>/iu,
          "<tbody><tr><td>2008</td><td>TOYOTA</td><td>TUNDRA</td><td>5TBBT54178S460872</td><td>WHITE</td><td>22</td><td>12/30/25</td></tr></tbody>",
        ),
      },
      "below-minimum-floor",
    ],
  ] as const)("holds yard on %s (%s)", async (_label, patch, expectedReason) => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording(patch),
        maxTransientAdvances: 0,
      }),
    );

    const outcomes =
      ChunkRunOutcome.$is("RetryLater")(res.finalOutcome) ||
      ChunkRunOutcome.$is("Failed")(res.finalOutcome)
        ? res.finalOutcome.outcomes
        : [];

    const outcome = outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
      expect(outcome.reason).toBe(expectedReason);
    }
  });

  test("drops departed prior cars while keeping prior cars whose VIN is rejected today", async () => {
    const basePrior: CensusVehicle = {
      source: "bigd",
      vin: "5TBBT54178S460872",
      year: 2008,
      make: "Toyota",
      model: "TUNDRA",
      color: "White",
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: "idaho-falls",
      locationName: "Big D Pick & Pull",
      locationCity: "Idaho Falls",
      state: "Idaho",
      stateAbbr: "ID",
      lat: 43.525879698073,
      lng: -112.007922057112,
      section: null,
      row: "22",
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const departedPrior: CensusVehicle = {
      ...basePrior,
      vin: "1HGCM82633A004352",
      year: 2003,
      make: "Honda",
      model: "ACCORD",
    };

    const rejectedVinPrior: CensusVehicle = {
      ...basePrior,
      vin: "1G3AM47A5ER396936",
      year: 1984,
      make: "Oldsmobile",
      model: "CUTLASS",
    };

    const priorVehicles = [basePrior, departedPrior, rejectedVinPrior];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording(),
        priorState: {
          priorCountsByYard: new Map([["idaho-falls", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["idaho-falls", priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.keptVehicles.map((k) => k.vin)).toEqual([rejectedVinPrior.vin]);
    }

    const publishedVins = new Set(res.vehicles.map((e) => e.vehicle.vin));
    expect(publishedVins.has(basePrior.vin)).toBe(true);
    expect(publishedVins.has(departedPrior.vin)).toBe(false);
    expect(publishedVins.has(rejectedVinPrior.vin)).toBe(false);
  });

  test("accepts Cloudflare cache HIT inventory without Age header and logs warning", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({
          bootstrapHeaders: {
            "cf-cache-status": "HIT",
            age: "2154",
            "cache-control": "max-age=7200",
          },
          contactHeaders: {
            "cf-cache-status": "EXPIRED",
            "cache-control": "max-age=7200",
          },
          inventoryHeaders: {
            "cf-cache-status": "HIT",
            "cache-control": "max-age=7200",
            server: "cloudflare",
          },
        }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.observedCount).toBe(288);
      }
    }

    expect(res.vehicles).toHaveLength(288);
    expect(res.rejectedDetails).toHaveLength(7);
    expect(res.warnings).toContain(
      "Cache HIT without Age header for https://bigdsalvage.com/inventory/ (listing); accepted.",
    );
  });

  test("ignores a shorter matching-header table placed above #vehicles and holds missing or duplicate #vehicles tables", async () => {
    const recentArrivalsTable = [
      '<table id="recent-arrivals">',
      "<thead><tr><th>Year</th><th>Make</th><th>Model</th><th>VIN</th><th>Color</th><th>Vehicle Row</th><th>Arrival Date</th></tr></thead>",
      "<tbody><tr><td>2008</td><td>TOYOTA</td><td>TUNDRA</td><td>5TBBT54178S460872</td><td>WHITE</td><td>22</td><td>12/30/25</td></tr></tbody>",
      "</table>",
    ].join("");

    const withSecondaryAbove = bigdNative.opening.replace(
      '<table id="vehicles"',
      `${recentArrivalsTable}<table id="vehicles"`,
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ inventoryHtml: withSecondaryAbove }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(288);

    const duplicateVehiclesTable = bigdNative.opening.replace(
      '<table id="vehicles"',
      `${recentArrivalsTable.replace('id="recent-arrivals"', 'id="vehicles"')}<table id="vehicles"`,
    );

    const missingIdTable = bigdNative.opening.replace('<table id="vehicles"', "<table");

    for (const [label, inventoryHtml] of [
      ["duplicate #vehicles table", duplicateVehiclesTable],
      ["missing id=vehicles", missingIdTable],
    ] as const) {
      const held = await Effect.runPromise(
        replayRecordedRun({
          definition: BIGD_SOURCE,
          recording: makeRecording({ inventoryHtml }),
          maxTransientAdvances: 0,
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(held.finalOutcome), label).toBe(true);

      if (ChunkRunOutcome.$is("Failed")(held.finalOutcome)) {
        const outcome = held.finalOutcome.outcomes[0];
        expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome), label).toBe(
          true,
        );

        if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
          expect(outcome.reason, label).toBe("unreadable-opening");
        }
      }
    }
  });

  test("excludes WordPress admin-ajax.php scripts while still catching external ajax DataTables configs", async () => {
    const wpAjaxScripts = [
      '<script>var wpPlugin = { ajax: "/wp-admin/admin-ajax.php" };</script>',
      '<script>var wpBlock = { "ajax": "/wp-admin/admin-ajax.php?action=ping" };</script>',
      '<script>var wpLocalized = {"ajax":"https:\\/\\/bigdsalvage.com\\/wp-admin\\/admin-ajax.php"};</script>',
    ].join("");

    const withWpAjax = bigdNative.opening.replace("</body>", `${wpAjaxScripts}</body>`);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BIGD_SOURCE,
        recording: makeRecording({ inventoryHtml: withWpAjax }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(288);

    for (const [label, script] of [
      [
        "unquoted external ajax config",
        '<script>window.tableOpts={ajax:"/inventory-rows"};</script>',
      ],
      [
        "quoted external ajax config",
        '<script>window.tableOpts={"ajax":"/inventory-rows"};</script>',
      ],
      [
        "object ajax config",
        '<script>window.tableOpts={ajax:{url:"/wp-admin/admin-ajax.php",data:{action:"vehicles"}}};</script>',
      ],
      [
        "wp admin-ajax plus real ajax config in same script",
        '<script>var wp={ajax:"/wp-admin/admin-ajax.php"};window.tableOpts={ajax:"/inventory-rows"};</script>',
      ],
    ] as const) {
      const held = await Effect.runPromise(
        replayRecordedRun({
          definition: BIGD_SOURCE,
          recording: makeRecording({
            inventoryHtml: bigdNative.opening.replace("</body>", `${script}</body>`),
          }),
          maxTransientAdvances: 0,
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(held.finalOutcome), label).toBe(true);

      if (ChunkRunOutcome.$is("Failed")(held.finalOutcome)) {
        const outcome = held.finalOutcome.outcomes[0];
        expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome), label).toBe(
          true,
        );

        if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
          expect(outcome.reason, label).toBe("owner-or-config-changed");
        }
      }
    }
  });
});
