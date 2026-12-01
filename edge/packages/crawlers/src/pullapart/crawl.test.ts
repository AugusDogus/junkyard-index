import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { closePullapartYard } from "./closure.ts";
import {
  crawlPullapartMake,
  planPullapartMake,
  pullapartGeo,
  pullapartLocations,
  pullapartMakes,
} from "./crawl.ts";
import type { PullapartRequest } from "./request.ts";
import type { PullapartRead } from "./crawl-document.ts";
import type { PullapartRow } from "./wire.ts";

const location = {
  locationID: 3,
  locationName: "Atlanta South",
  cityName: "Conley",
  stateName: "GA",
  zipCode: "30288",
  siteTypeID: 3,
  address1: "Fixture",
  address2: "",
  phone: "",
};

const make = { makeID: 6, makeName: "ACURA", rareFind: false, dateModified: "", dateCreated: "" };

const row: PullapartRow = {
  vinID: 123,
  ticketID: 246,
  lineID: 12,
  locID: 3,
  locName: "Atlanta South",
  makeID: 6,
  makeName: "ACURA",
  modelID: 10,
  modelName: "MDX",
  modelYear: 2006,
  row: 304,
  vin: "2HNYD18866H537719",
  dateYardOn: "2026-01-22T12:00:00",
  vinDecodedId: 1,
  extendedInfo: null,
};

const unit = {
  runId: "fixture",
  day: "2026-11-30",
  location,
  geo: { lat: 33.6, lng: -84.3 },
  makeId: make.makeID,
};

const group = (rows: readonly PullapartRow[]) =>
  JSON.stringify([{ locationID: 3, exact: rows, other: [], inventory: null }]);

const noCache = () => Effect.succeed([]);

const doc = (request: PullapartRequest, status: number, body: string) =>
  Effect.succeed({ request, status, body });

const run = (read: PullapartRead<never, never>) => crawlPullapartMake(unit, read, noCache);

const failure = async <A, E>(effect: Effect.Effect<A, E>) =>
  expect(Result.isFailure(await Effect.runPromise(Effect.result(effect)))).toBe(true);

test("one directory, ZIP lookup and make manifest are bound to their requests", async () => {
  const read: PullapartRead<never, never> = (request) => {
    if (request.kind === "locations")
      return doc(
        request,
        200,
        JSON.stringify([
          {
            ...location,
            idNumber: 3,
            nameItem: "loc",
            phoneCarBuying: "",
            phoneUsedCar: null,
            distanceInMiles: 0,
            taxRate: 0,
            warrantyDays: 0,
            coreDays: 0,
            allowsCashReturns: 0,
            email: "",
            passcodeForMiscItems: false,
            retailEmail: "",
            environmentalFeeRate: 0,
            environmentalFeeCap: 0,
            locationShortName: "atl",
          },
        ]),
      );

    if (request.kind === "geo")
      return doc(
        request,
        200,
        JSON.stringify({
          places: [
            {
              latitude: "33.6",
              longitude: "-84.3",
              "place name": "Conley",
              state: "Georgia",
              "state abbreviation": "GA",
            },
          ],
        }),
      );

    return doc(request, 200, JSON.stringify([make]));
  };

  expect(await Effect.runPromise(pullapartLocations(read, [3]))).toEqual([location]);
  await failure(pullapartLocations(read, [4]));
  expect(await Effect.runPromise(pullapartGeo(read, "30288-1100"))).toEqual(unit.geo);
  expect(await Effect.runPromise(pullapartMakes(read, 3))).toEqual([make]);
  expect(await Effect.runPromise(pullapartMakes((req) => doc(req, 200, "[]"), 3))).toEqual([]);
});

test("a complete make with verified negative enrichment and an eligible cache hit", async () => {
  const requested: string[] = [];
  const second = { ...row, vin: "2HNYD18866H537720", ticketID: 247 };

  const read: PullapartRead<never, never> = (req) => {
    requested.push(req.kind);

    return req.kind === "search" ? doc(req, 200, group([row, second])) : doc(req, 404, "");
  };

  const stored = {
    source: "pullapart",
    vin: second.vin,
    stockNumber: "247",
    locationCode: "3",
    imageUrl: null,
    color: "Blue",
    trim: null,
    engine: null,
    transmission: null,
  };

  const loadCached = () => Effect.succeed([stored]);

  const plan = await Effect.runPromise(
    planPullapartMake(
      { day: unit.day, locationId: location.locationID, makeId: make.makeID },
      read,
      loadCached,
    ),
  );

  expect(requested.splice(0)).toEqual(["search"]);
  expect(plan.enrichments).toEqual([
    { locID: row.locID, ticketID: row.ticketID, lineID: row.lineID },
  ]);
  const page = await Effect.runPromise(crawlPullapartMake(unit, read, loadCached));

  expect(requested).toEqual(["search", "detail", "image"]);
  expect(page.vehicles.map((v) => v.vin)).toEqual([row.vin, second.vin]);
  expect(page.vehicles[1]?.color).toBe("Blue");

  const closed = await Effect.runPromise(
    closePullapartYard("fixture", 3, [6], () => Effect.succeed(page)),
  );

  expect(closed.vehicles).toEqual(page.vehicles);
});

test("the first block prevents further enrichment and an archived POST for another make is refused", async () => {
  for (const [status, body] of [
    [429, ""],
    [403, ""],
    [200, "<title>Just a moment...</title>"],
  ] as const) {
    const seen: string[] = [];
    await failure(
      run((req) => {
        seen.push(req.kind);

        return req.kind === "search"
          ? doc(req, 200, group([row, { ...row, vin: "2HNYD18866H537720", ticketID: 247 }]))
          : doc(req, status, body);
      }),
    );
    expect(seen).toEqual(["search", "detail"]);
  }

  await failure(run((req) => doc({ ...req, body: '{"MakeID":7}' }, 200, group([row]))));
});

test("missing or malformed enrichments never produce a partial make", async () => {
  await failure(
    run((req) => (req.kind === "search" ? doc(req, 200, group([row])) : doc(req, 500, ""))),
  );
  await failure(
    run((req) => (req.kind === "search" ? doc(req, 200, group([row])) : doc(req, 200, "null"))),
  );
  await failure(run((req) => doc(req, 200, "[]")));
  await failure(run((req) => doc(req, 200, group([{ ...row, locID: 4 }]))));
});

test("a verified empty make emits no vehicles or enrichment requests", async () => {
  const requested: string[] = [];

  const page = await Effect.runPromise(
    run((req) => {
      requested.push(req.kind);

      return doc(req, 200, group([]));
    }),
  );

  expect(requested).toEqual(["search"]);
  expect(page).toEqual({ runId: "fixture", locationId: 3, makeId: 6, vehicles: [] });
});

test("blank make and model rows drop from the legacy batch while empty details retain inline enrichment", async () => {
  const page = await Effect.runPromise(
    run((req) => {
      if (req.kind === "search")
        return doc(
          req,
          200,
          group([
            row,
            { ...row, vin: "SKIPPED", modelName: " " },
            { ...row, vin: "OTHER", makeName: " " },
          ]),
        );

      return req.kind === "detail" ? doc(req, 200, "{}") : doc(req, 404, "");
    }),
  );

  expect(page.vehicles.map((vehicle) => vehicle.vin)).toEqual([row.vin]);
  expect(page.vehicles[0]?.engine).toBeNull();
});

test("yard closure rejects missing, stale or foreign make pages and duplicate make IDs", async () => {
  const page = await Effect.runPromise(
    run((req) => (req.kind === "search" ? doc(req, 200, group([row])) : doc(req, 404, ""))),
  );

  const close = <A>(makeIds: readonly number[], load: (id: number) => A) =>
    closePullapartYard("fixture", 3, makeIds, (id) => Effect.succeed(load(id)));

  for (const invalid of [
    null,
    { ...page, runId: "earlier" },
    { ...page, locationId: 4 },
    { ...page, makeId: 7 },
    { ...page, vehicles: page.vehicles.map((v) => ({ ...v, locationCode: "9" })) },
  ])
    await failure(close([6], () => invalid));
  await failure(close([6, 6], () => page));
});

test("yard closure preserves make ID then native order including duplicate VINs across makes", async () => {
  const make6 = await Effect.runPromise(
    run((req) =>
      req.kind === "search"
        ? doc(
            req,
            200,
            group([
              { ...row, vin: "Z" },
              { ...row, vin: "A" },
            ]),
          )
        : doc(req, 404, ""),
    ),
  );

  const make8 = {
    ...make6,
    makeId: 8,
    vehicles: make6.vehicles.map((v) => ({ ...v, stockNumber: "new" })),
  };

  const empty = { ...make6, makeId: 7, vehicles: [] };

  const pages = new Map([
    [6, make6],
    [7, empty],
    [8, make8],
  ]);

  const closed = await Effect.runPromise(
    closePullapartYard("fixture", 3, [8, 6, 7], (id) => Effect.succeed(pages.get(id))),
  );

  expect(closed.makeIds).toEqual([6, 7, 8]);
  expect(closed.vehicles.map(({ vin, stockNumber }) => [vin, stockNumber])).toEqual([
    ["Z", "246"],
    ["A", "246"],
    ["Z", "new"],
    ["A", "new"],
  ]);
  expect(
    await Effect.runPromise(
      closePullapartYard("fixture", 3, [], () => Effect.die("unexpected make fetch")),
    ),
  ).toEqual({ runId: "fixture", locationId: 3, makeIds: [], vehicles: [] });
});
