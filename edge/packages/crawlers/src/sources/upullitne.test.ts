import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { EnginePhotoMirror } from "../engine/photo-mirror.ts";
import type {
  CensusVehicle,
  IngestionDay,
  PriorRunSnapshot,
  SourceDefinition,
} from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { type YardConnectProRow, type YardConnectProState } from "../platforms/yardconnect-pro.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  UPULLITNE_CONFIG,
  UPULLITNE_INVENTORY_URL,
  UPULLITNE_SOURCE,
  UPULLITNE_YARDS,
} from "./upullitne.ts";

const DAY: IngestionDay = "2026-12-31";
const AJAX_URL = "https://upullitne.com/wp-admin/admin-ajax.php";
const NONCE = "329bc9ac90";
const SIG = "f".repeat(40);

const TEST_SOURCE: SourceDefinition<YardConnectProRow, YardConnectProState> = {
  ...UPULLITNE_SOURCE,
  yards: {
    kind: "static",
    yards:
      UPULLITNE_SOURCE.yards.kind === "static"
        ? UPULLITNE_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
        : [],
  },
};

function signedYardSmartPhoto(blobId: string): string {
  const blob = Buffer.from(
    JSON.stringify({
      _rails: { message: blobId, exp: "2027-01-01T01:04:00.000Z", pur: "blob_id" },
    }),
    "utf8",
  ).toString("base64");

  const variation = Buffer.from(
    JSON.stringify({ _rails: { message: "thumb", exp: null, pur: "variation" } }),
    "utf8",
  ).toString("base64");

  return `https://api.yardsmartapp.com/rails/active_storage/representations/redirect/${blob}--${SIG}/${variation}--${SIG}/image.jpg`;
}

interface SyntheticCar {
  readonly vehicleId: string;
  readonly stockNumber: string;
  readonly locationLabel: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color?: string;
  readonly engine?: string;
  readonly row?: string;
  readonly dateSet?: string;
  readonly photoUrl?: string | null;
}

const MAKES = [
  "Acura",
  "Audi",
  "BMW",
  "Buick",
  "Cadillac",
  "Chevrolet",
  "Chrysler",
  "Dodge",
  "Ford",
  "GMC",
  "Honda",
  "Hyundai",
  "Jeep",
  "Kia",
  "Land Rover",
  "Nissan",
  "Subaru",
  "Toyota",
];

function makeBootstrapHtml(): string {
  const payload = JSON.stringify({
    ajax_url: AJAX_URL,
    display_toggle: "1",
    default_view: "table",
    nonce: NONCE,
  });

  return `<!doctype html><html><head><script>var yardconnectPublic = ${payload};</script></head><body>
    <select id="yardconnect-location" name="location">
      <option value="">All Locations</option>
      <option value="Des Moines">Des Moines</option>
      <option value="Lincoln">Lincoln</option>
      <option value="North">Omaha North</option>
      <option value="South">Omaha South</option>
    </select>
    <select id="yardconnect-make" name="make">
      <option value="">Select Make</option>
      <option value="all">Show All Makes</option>
      ${MAKES.map((m) => `<option value="${m}">${m}</option>`).join("")}
    </select>
  </body></html>`;
}

function makeAjaxHtml(
  tableCars: readonly SyntheticCar[],
  gridCars: readonly SyntheticCar[],
  currentPage = 1,
  maxPage = 1,
): string {
  const rows = tableCars
    .map((c) => {
      const thumb =
        c.photoUrl !== null && c.photoUrl !== undefined
          ? `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${c.stockNumber}" data-full="${c.photoUrl}"></svg></span>`
          : `<span class="thumbnail-wrapper yardconnect-no-image-placeholder" aria-hidden="true"></span>`;

      return `<tr>
        <td class="thumbnail">${thumb}</td>
        <td>${c.locationLabel}</td>
        <td>${c.make}</td>
        <td>${c.model}</td>
        <td>${c.year}</td>
        <td>${c.color ?? "SILVER"}</td>
        <td>Sedan</td>
        <td>${c.engine ?? "2.4L 4cyl"}</td>
        <td>${c.row ?? "YARD 216"}</td>
        <td>${c.dateSet ?? "12/30/26"}</td>
      </tr>`;
    })
    .join("\n");

  const cards = gridCars
    .map((c) => {
      const hasPhoto = c.photoUrl !== null && c.photoUrl !== undefined;
      const imgCls = hasPhoto ? "" : "yc-no-gallery";
      const mainCls = hasPhoto ? "main-image" : "main-image no-gallery";

      const imgUrl =
        c.photoUrl ??
        "https://upullitne.com/wp-content/uploads/2026/08/img-yardconnect-pro-photo-not-available.webp";

      return `<div class="yardconnect-vehicle-card">
        <div class="yardconnect-vehicle-card-img custom-gallery ${imgCls}" data-vehicle-id="${c.vehicleId}" data-stock-number="${c.stockNumber}">
          <img src="${imgUrl}" class="${mainCls}" data-full="${imgUrl}" alt="${c.year} ${c.make} ${c.model}">
          <div class="hidden-gallery" style="display: none;"></div>
        </div>
        <div class="yardconnect-vehicle-info">
          <h3 class="yardconnect-card-title">${c.year} ${c.make} ${c.model}</h3>
          <p class="yardconnect-card-details"><strong>Location:</strong> ${c.locationLabel}</p>
          <p class="yardconnect-card-details"><strong>Color:</strong> ${c.color ?? "SILVER"}</p>
          <p class="yardconnect-card-details"><strong>Body Style:</strong> Sedan</p>
          <p class="yardconnect-card-details"><strong>Engine:</strong> ${c.engine ?? "2.4L 4cyl"}</p>
          <p class="yardconnect-card-details"><strong>Yard Row:</strong> ${c.row ?? "YARD 216"}</p>
          <p class="yardconnect-card-details"><strong>Date Set:</strong> ${c.dateSet ?? "12/30/26"}</p>
        </div>
      </div>`;
    })
    .join("\n");

  const pagination =
    maxPage > 1
      ? `<div class="yardconnect-pagination"><span aria-current="page" class="page-numbers current">${currentPage}</span><a class="page-numbers" href="/wp-admin/admin-ajax.php?paged_yardconnect-global-1=${maxPage}">${maxPage}</a></div>`
      : "";

  return `<div class="yardconnect-vehicles-wrapper">
    <div class="yardconnect-vehicles-table-view">
      <table class="yardconnect-vehicles-table">
        <thead><tr><th class="thumbnail">Image</th><th>Location</th><th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Body Style</th><th>Engine</th><th>Yard Row</th><th>Date Set</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="yardconnect-vehicles-grid-view">
      <div class="yardconnect-vehicles-grid">${cards}</div>
    </div>
  </div>${pagination}`;
}

function formBody(locationParam: string, page?: number): string {
  const params = new URLSearchParams();
  params.set("action", "yardconnect_search_vehicles");
  params.set("nonce", NONCE);
  params.set("location", locationParam);
  params.set("make", "all");
  params.set("model", "all");
  params.set("view", "grid");

  if (page !== undefined && page > 1) {
    params.set("paged_yardconnect-global-1", String(page));
  }

  return params.toString();
}

function makeEntry(
  method: "GET" | "POST",
  url: string,
  requestBody: string | null,
  bodyText: string,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "upullitne",
      day: DAY,
      runId: "upullitne-unit",
      request: { method, url, requestBody },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function buildFourYardRecording(options?: {
  readonly shiftVehicleIds?: boolean;
  readonly addConflictingDuplicateInLincoln?: boolean;
  readonly giveLincolnCruzePhoto?: boolean;
}): RecordedRun {
  const idOffset = options?.shiftVehicleIds === true ? 5000 : 0;

  const lincolnCars: SyntheticCar[] = [
    {
      vehicleId: String(1 + idOffset),
      stockNumber: "000000027001",
      locationLabel: "Lincoln",
      year: 2015,
      make: "Ford",
      model: "Fusion",
      color: "RED",
      photoUrl: signedYardSmartPhoto("lincoln-1"),
    },
    {
      vehicleId: String(2 + idOffset),
      stockNumber: "000000027002",
      locationLabel: "Lincoln",
      year: 2013,
      make: "Chevrolet",
      model: "Cruze",
      color: "WHITE",
      photoUrl:
        options?.giveLincolnCruzePhoto === true ? signedYardSmartPhoto("lincoln-2-new") : null,
    },
    {
      vehicleId: String(3 + idOffset),
      stockNumber: "000000027003",
      locationLabel: "Lincoln",
      year: 2011,
      make: "Honda",
      model: "Accord",
      color: "BLUE",
      photoUrl: signedYardSmartPhoto("lincoln-3"),
    },
    {
      vehicleId: String(4 + idOffset),
      stockNumber: "000000027004",
      locationLabel: "Lincoln",
      year: 2010,
      make: "Toyota",
      model: "Corolla",
      color: "SILVER",
      photoUrl: signedYardSmartPhoto("lincoln-4"),
    },
    {
      vehicleId: String(5 + idOffset),
      stockNumber: "000000027005",
      locationLabel: "Lincoln",
      year: 2012,
      make: "Nissan",
      model: "Altima",
      color: "BLACK",
      photoUrl: signedYardSmartPhoto("lincoln-5"),
    },
    {
      vehicleId: String(6 + idOffset),
      stockNumber: "000000027006",
      locationLabel: "Lincoln",
      year: 2014,
      make: "Jeep",
      model: "Cherokee",
      color: "GRAY",
      photoUrl: signedYardSmartPhoto("lincoln-6"),
    },
  ];

  if (options?.addConflictingDuplicateInLincoln === true) {
    lincolnCars.push({
      vehicleId: String(99 + idOffset),
      stockNumber: "000000027001",
      locationLabel: "Lincoln",
      year: 2018,
      make: "Subaru",
      model: "Outback",
      color: "GREEN",
      row: "YARD 999",
      photoUrl: signedYardSmartPhoto("lincoln-dup"),
    });
  }

  const omahaNorthCars: readonly SyntheticCar[] = [
    {
      vehicleId: String(10 + idOffset),
      stockNumber: "000000027185",
      locationLabel: "Omaha North",
      year: 1988,
      make: "Ford",
      model: "Bronco II",
      color: "WHITE",
      engine: "2.9L 6cyl",
      row: "YARD 305",
      photoUrl: signedYardSmartPhoto("north-1"),
    },
    {
      vehicleId: String(11 + idOffset),
      stockNumber: "000000027186",
      locationLabel: "Omaha North",
      year: 2006,
      make: "Chevrolet",
      model: "Malibu",
      color: "GOLD",
      photoUrl: null,
    },
  ];

  const omahaSouthCars: readonly SyntheticCar[] = [
    {
      vehicleId: String(20 + idOffset),
      stockNumber: "000000027274",
      locationLabel: "Omaha South",
      year: 2015,
      make: "Buick",
      model: "Encore",
      color: "SILVER",
      engine: "1.4L 4cyl",
      row: "YARD 216",
      photoUrl: null,
    },
    {
      vehicleId: String(21 + idOffset),
      stockNumber: "000000027252",
      locationLabel: "Omaha South",
      year: 2010,
      make: "Acura",
      model: "TSX",
      color: "SILVER",
      engine: "2.4L 4cyl",
      row: "YARD 110",
      photoUrl: null,
    },
  ];

  const desMoinesCars: readonly SyntheticCar[] = [
    {
      vehicleId: String(30 + idOffset),
      stockNumber: "000000027101",
      locationLabel: "Des Moines",
      year: 2010,
      make: "Chevrolet",
      model: "Impala",
      color: "RED",
      engine: "3.5L 6cyl",
      row: "YARD 216",
      photoUrl: null,
    },
    {
      vehicleId: String(31 + idOffset),
      stockNumber: "000000026411",
      locationLabel: "Des Moines",
      year: 2001,
      make: "Toyota",
      model: "Camry",
      color: "GRAY",
      engine: "2.2L 4cyl",
      row: "YARD 105 11",
      dateSet: "12/27/26",
      photoUrl: signedYardSmartPhoto("desmoines-2"),
    },
  ];

  return {
    source: "upullitne",
    day: DAY,
    runId: "upullitne-unit",
    pages: [
      makeEntry("GET", UPULLITNE_INVENTORY_URL, null, makeBootstrapHtml()),
      makeEntry(
        "POST",
        AJAX_URL,
        formBody("Lincoln"),
        makeAjaxHtml(lincolnCars, lincolnCars, 1, 1),
      ),
      makeEntry(
        "POST",
        AJAX_URL,
        formBody("North"),
        makeAjaxHtml(omahaNorthCars, omahaNorthCars, 1, 1),
      ),
      makeEntry(
        "POST",
        AJAX_URL,
        formBody("South"),
        makeAjaxHtml(omahaSouthCars, omahaSouthCars, 1, 1),
      ),
      makeEntry(
        "POST",
        AJAX_URL,
        formBody("Des Moines"),
        makeAjaxHtml(desMoinesCars, desMoinesCars, 1, 1),
      ),
    ],
  };
}

describe("U Pull-It Nebraska unified source metadata", () => {
  test("declares all 4 verified NE & IA yards, vin-or-yard-id mode, and YardConnect Pro platform", () => {
    expect(UPULLITNE_SOURCE.source).toBe("upullitne");
    expect(UPULLITNE_SOURCE.identityMode).toBe("vin-or-yard-id");
    expect(UPULLITNE_SOURCE.site.platform).toBe("yardconnect-pro");
    expect(UPULLITNE_SOURCE.yards.kind).toBe("static");
    expect(UPULLITNE_YARDS).toHaveLength(4);
    expect(UPULLITNE_CONFIG.pricesUrl).toBe("https://upullitne.com/parts-pricelist/");

    const byCode = new Map(UPULLITNE_YARDS.map((y) => [y.code, y]));

    expect(byCode.get("LINCOLN")).toMatchObject({
      code: "LINCOLN",
      name: "U Pull-It Nebraska - Lincoln",
      address: "6300 N. 70th Street",
      city: "Lincoln",
      state: "NE",
      stateName: "Nebraska",
      postalCode: "68507",
      lat: 40.8715,
      lng: -96.6256,
      phone: "402-467-4101",
      service: { kind: "self_service" },
      initialMinimumCount: 270,
    });

    expect(byCode.get("OMAHA NORTH")).toMatchObject({
      code: "OMAHA NORTH",
      address: "1405 Grace Street",
      city: "Omaha",
      state: "NE",
      postalCode: "68110",
      phone: "402-342-0831",
      service: { kind: "self_service" },
      initialMinimumCount: 220,
    });

    expect(byCode.get("OMAHA SOUTH")).toMatchObject({
      code: "OMAHA SOUTH",
      address: "5600 S. 60th Street",
      city: "Omaha",
      state: "NE",
      postalCode: "68117",
      phone: "402-734-6029",
      service: { kind: "self_service" },
      initialMinimumCount: 270,
    });

    expect(byCode.get("DES MOINES")).toMatchObject({
      code: "DES MOINES",
      address: "1600 NE 44th Ave",
      city: "Des Moines",
      state: "IA",
      stateName: "Iowa",
      postalCode: "50313",
      phone: "515-528-3600",
      service: { kind: "self_service" },
      initialMinimumCount: 200,
    });
  });
});

describe("U Pull-It Nebraska engine replay", () => {
  test("crawls all 4 yards, mints ~nv1 keys strictly from data-stock-number, and mirrors YardSmart photos", async () => {
    const mirrored: string[] = [];

    const mirror: EnginePhotoMirror = {
      preserve(req, month) {
        mirrored.push(req.sourceUrl);
        const hash = String(mirrored.length).padStart(64, "a");

        return Effect.succeed({
          kind: "preserved",
          imageUrl: `/api/inventory-photos/m/${month}/${hash}`,
        });
      },
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: buildFourYardRecording(),
        photoMirror: mirror,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    const vehicles = res.vehicles.map((e) => e.vehicle);
    expect(vehicles).toHaveLength(12);
    expect(mirrored).toHaveLength(7);

    const byKey = new Map(vehicles.map((v) => [v.vin, v]));

    const lincolnCar = byKey.get("~nv1:upullitne:LINCOLN:000000027001:g1");
    expect(lincolnCar).toBeDefined();
    expect(lincolnCar?.make).toBe("Ford");
    expect(lincolnCar?.model).toBe("Fusion");
    expect(lincolnCar?.color).toBe("Red");
    expect(lincolnCar?.pricesUrl).toBe("https://upullitne.com/parts-pricelist/");
    expect(lincolnCar?.imageUrl?.startsWith("/api/inventory-photos/m/")).toBe(true);

    const southCar = byKey.get("~nv1:upullitne:OMAHA%20SOUTH:000000027274:g1");
    expect(southCar).toBeDefined();
    expect(VehicleKey.isSynthetic(southCar?.vin ?? "")).toBe(true);
    expect(southCar?.make).toBe("Buick");
    expect(southCar?.model).toBe("Encore");
    expect(southCar?.engine).toBe("1.4L 4cyl");
    expect(southCar?.row).toBe("YARD 216");
    expect(southCar?.availableDate).toBe("2026-12-30");
    expect(southCar?.imageUrl).toBeNull();

    const desMoinesCar = byKey.get("~nv1:upullitne:DES%20MOINES:000000026411:g1");
    expect(desMoinesCar).toBeDefined();
    expect(desMoinesCar?.stateAbbr).toBe("IA");
    expect(desMoinesCar?.availableDate).toBe("2026-12-27");
    expect(desMoinesCar?.imageUrl?.startsWith("/api/inventory-photos/m/")).toBe(true);

    const northCar = byKey.get("~nv1:upullitne:OMAHA%20NORTH:000000027185:g1");
    expect(northCar).toBeDefined();
    expect(northCar?.year).toBe(1988);
    expect(northCar?.model).toBe("Bronco II");
  });

  test("3-way priors with shifted data-vehicle-id: retains identical ~nv1 keys, drops departed car, and isolates conflicting stock duplicates", async () => {
    const baseline = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: buildFourYardRecording(),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(baseline.finalOutcome)).toBe(true);
    const liveVehicles = baseline.vehicles.map((e) => e.vehicle);
    expect(liveVehicles).toHaveLength(12);
    expect(liveVehicles.some((v) => v.imageUrl?.includes("yardsmartapp.com"))).toBe(false);

    const byYard = new Map<string, CensusVehicle[]>();

    for (const v of liveVehicles) {
      const list = byYard.get(v.locationCode) ?? [];
      list.push(v);
      byYard.set(v.locationCode, list);
    }

    const lincolnFirst = byYard.get("LINCOLN")?.[0];

    if (lincolnFirst === undefined) throw new Error("Expected Lincoln baseline vehicle.");

    const departed: CensusVehicle = {
      ...lincolnFirst,
      vin: "~nv1:upullitne:LINCOLN:000000099999:g1",
      stockNumber: "000000099999",
    };

    const withDepartedPrior: PriorRunSnapshot = {
      priorCountsByYard: new Map(
        [...byYard.entries()].map(([code, list]) => [
          code,
          code === "LINCOLN" ? list.length + 1 : list.length,
        ]),
      ),
      priorVehiclesByYard: new Map(
        [...byYard.entries()].map(([code, list]) => [
          code,
          code === "LINCOLN" ? [...list, departed] : list,
        ]),
      ),
    };

    const shifted = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: buildFourYardRecording({ shiftVehicleIds: true }),
        priorState: withDepartedPrior,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(shifted.finalOutcome)).toBe(true);
    const shiftedVins = shifted.vehicles.map((e) => e.vehicle.vin).sort();
    const baselineVins = liveVehicles.map((v) => v.vin).sort();
    expect(shiftedVins).toEqual(baselineVins);
    expect(shiftedVins.includes(departed.vin)).toBe(false);

    // Same-day duplicate stock number with conflicting YMM in Lincoln is held out while other cars publish.
    const dupRes = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: buildFourYardRecording({ addConflictingDuplicateInLincoln: true }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(dupRes.finalOutcome)).toBe(true);
    expect(dupRes.vehicles.some((e) => e.vehicle.stockNumber === "000000027001")).toBe(false);
    expect(dupRes.vehicles).toHaveLength(11);

    if (ChunkRunOutcome.$is("Complete")(dupRes.finalOutcome)) {
      const lincolnOutcome = dupRes.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "LINCOLN",
      );

      expect(lincolnOutcome !== undefined).toBe(true);
    }
  });

  test("no-photo to photo transition retains the exact same ~nv1 key and mirrors the new photo", async () => {
    const newCruzeUrl = signedYardSmartPhoto("lincoln-2-new");

    const mirror: EnginePhotoMirror = {
      preserve(req, month) {
        const idx = req.sourceUrl === newCruzeUrl ? "2" : "1";

        return Effect.succeed({
          kind: "preserved",
          imageUrl: `/api/inventory-photos/m/${month}/${idx.repeat(64)}`,
        });
      },
    };

    const day1 = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: buildFourYardRecording({ giveLincolnCruzePhoto: false }),
        photoMirror: mirror,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(day1.finalOutcome)).toBe(true);
    const day1Cruze = day1.vehicles.find((e) => e.vehicle.stockNumber === "000000027002")?.vehicle;
    expect(day1Cruze?.vin).toBe("~nv1:upullitne:LINCOLN:000000027002:g1");
    expect(day1Cruze?.imageUrl).toBeNull();

    const byYard = new Map<string, CensusVehicle[]>();

    for (const entry of day1.vehicles) {
      const list = byYard.get(entry.vehicle.locationCode) ?? [];
      list.push(entry.vehicle);
      byYard.set(entry.vehicle.locationCode, list);
    }

    const day2 = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: buildFourYardRecording({ giveLincolnCruzePhoto: true }),
        photoMirror: mirror,
        priorState: {
          priorCountsByYard: new Map([...byYard.entries()].map(([c, list]) => [c, list.length])),
          priorVehiclesByYard: byYard,
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(day2.finalOutcome)).toBe(true);
    const day2Cruze = day2.vehicles.find((e) => e.vehicle.stockNumber === "000000027002")?.vehicle;
    expect(day2Cruze?.vin).toBe("~nv1:upullitne:LINCOLN:000000027002:g1");
    expect(day2Cruze?.imageUrl).toBe(`/api/inventory-photos/m/2026-12/${"2".repeat(64)}`);
  });
});
