import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { walkWrenchApart, WrenchApartArchiveError, WrenchApartBodies } from "./census.ts";
import { locationsUrl, vehiclesUrl } from "./documents.ts";
import type { WrenchApartYardCensus } from "./census.ts";

const sourceFixtures = new URL("../../../../../src/server/ingestion/fixtures/", import.meta.url);
const rest = Schema.Record(Schema.String, Schema.Json);

const Location = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.Int,
    geoLat: Schema.Finite,
    geoLng: Schema.Finite,
    name: Schema.String,
  }),
  [rest],
);

const Sample = Schema.StructWithRest(
  Schema.Struct({
    yard: Schema.Int,
    vin: Schema.String,
    photo: Schema.String,
    stockNumber: Schema.String,
  }),
  [rest],
);

const sample = Schema.decodeUnknownSync(Schema.Struct({ location: Location, vehicle: Sample }))(
  await Bun.file(new URL("wrenchapart-sample.json", sourceFixtures)).json(),
);

const media = Schema.decodeUnknownSync(Schema.Array(Sample))(
  await Bun.file(new URL("wrenchapart-media-links.json", sourceFixtures)).json(),
);

function archive() {
  const reads: string[] = [];
  const bodies = new Map<string, Uint8Array>();

  const build = (url: string, value: Schema.Json) => {
    const body = new TextEncoder().encode(JSON.stringify(value));
    const sha256 = createHash("sha256").update(body).digest("hex");
    bodies.set(sha256, body);

    return { url, status: 200, contentRange: null, link: null, bytes: body.length, sha256 };
  };

  const reader = {
    read: (receipt: { url: string; sha256: string }) => {
      reads.push(receipt.url);
      const body = bodies.get(receipt.sha256);

      return body
        ? Effect.succeed(body)
        : Effect.fail(new WrenchApartArchiveError({ message: "Fixture body unavailable" }));
    },
  };

  return { build, reader, reads };
}

test("replays retained location and vehicle payloads in yard ID order", async () => {
  const { build, reader, reads } = archive();
  const { location, vehicle } = sample;

  const locations = [
    location,
    { ...location, id: 3, name: "Lubbock" },
    { ...location, id: 4, name: "Belton" },
  ];

  const directory = build(locationsUrl, locations.toReversed());

  const census: WrenchApartYardCensus[] = [];
  await Effect.runPromise(
    walkWrenchApart(
      [
        {
          directory,
          catalog: build(vehiclesUrl(2), [vehicle, ...media.filter((record) => record.yard === 2)]),
        },
        {
          directory,
          catalog: build(
            vehiclesUrl(3),
            media.filter((record) => record.yard === 3),
          ),
        },
        {
          directory,
          catalog: build(
            vehiclesUrl(4),
            media.filter((record) => record.yard === 4),
          ),
        },
      ],
      (yard) =>
        Effect.sync(() => {
          census.push(yard);
        }),
    ).pipe(Effect.provideService(WrenchApartBodies, reader)),
  );

  expect(reads).toEqual([
    locationsUrl,
    vehiclesUrl(2),
    locationsUrl,
    vehiclesUrl(3),
    locationsUrl,
    vehiclesUrl(4),
  ]);
  expect(
    census.map(({ yard, raw, rejected, duplicates }) => [yard.code, raw, rejected, duplicates]),
  ).toEqual([
    ["2", 2, 0, 0],
    ["3", 1, 0, 0],
    ["4", 1, 0, 0],
  ]);
  const vehicles = census.flatMap(({ vehicles }) => vehicles);
  expect(vehicles[0]).toEqual({
    vin: vehicle.vin,
    source: "wrenchapart",
    year: 2010,
    make: "Nissan",
    model: "MAXIMA",
    color: "Maroon",
    stockNumber: "AWAP084120",
    imageUrl: vehicle.photo,
    availableDate: "2026-09-14T13:37:04.000Z",
    locationCode: "2",
    locationName: "Wrench-A-Part - Austin",
    locationCity: "Del Valle",
    state: "Texas",
    stateAbbr: "TX",
    lat: location.geoLat,
    lng: location.geoLng,
    section: null,
    row: "17",
    space: null,
    detailsUrl: `https://wrenchapart.com/vehicle-info/${vehicle.vin}`,
    partsUrl: null,
    pricesUrl: "https://wrenchapart.com/austin-price-list.html",
    engine: null,
    trim: null,
    transmission: null,
  });

  for (const native of media)
    expect(vehicles.find(({ vin }) => vin === native.vin)).toMatchObject({
      stockNumber: native.stockNumber,
      imageUrl: native.photo,
      locationCode: String(native.yard),
      detailsUrl: `https://wrenchapart.com/vehicle-info/${native.vin}`,
    });
});

test("fails before yielding a partial, misbound, corrupt or unqualified yard", async () => {
  const { build, reader } = archive();
  const { location, vehicle } = sample;
  const directory = build(locationsUrl, [location]);
  const catalog = build(vehiclesUrl(2), [vehicle]);

  for (const changed of [
    { directory, catalog: { ...catalog, status: 206 } },
    { directory, catalog: { ...catalog, contentRange: "bytes 0-10/20" } },
    { directory, catalog: { ...catalog, link: "<another-page>" } },
    { directory, catalog: { ...catalog, url: vehiclesUrl(3) } },
    { directory, catalog: { ...catalog, bytes: catalog.bytes - 1 } },
    { directory, catalog: build(vehiclesUrl(2), [vehicle, { ...vehicle, yard: 3 }]) },
    { directory, catalog: build(vehiclesUrl(2), []) },
    { directory, catalog: build(vehiclesUrl(2), [{ ...vehicle, vin: null }]) },
    { directory: build(locationsUrl, []), catalog },
    { directory: build(locationsUrl, [location, location]), catalog },
    { directory: build(locationsUrl, [location, { ...location, id: 3 }]), catalog },
    { directory: build(locationsUrl, [{ ...location, geoLng: 999 }]), catalog },
  ]) {
    let projected = 0;

    const effect = walkWrenchApart([changed], () =>
      Effect.sync(() => {
        projected++;
      }),
    );

    await expect(
      Effect.runPromise(effect.pipe(Effect.provideService(WrenchApartBodies, reader))),
    ).rejects.toBeDefined();
    expect(projected).toBe(0);
  }
});

test("keeps the first duplicate and preserves short provider VINs", async () => {
  const { build, reader } = archive();
  const { location, vehicle } = sample;

  const catalog = build(vehiclesUrl(2), [
    { ...vehicle, vin: " short/52# ", stockNumber: "FIRST" },
    { ...vehicle, vin: "SHORT/52#", stockNumber: "LATER" },
    { ...vehicle, vin: "REJECTED", modelYear: null },
  ]);

  const [yard] = await Effect.runPromise(
    Effect.gen(function* () {
      const results: WrenchApartYardCensus[] = [];
      yield* walkWrenchApart([{ directory: build(locationsUrl, [location]), catalog }], (census) =>
        Effect.sync(() => {
          results.push(census);
        }),
      );

      return results;
    }).pipe(Effect.provideService(WrenchApartBodies, reader)),
  );

  expect(yard).toMatchObject({
    raw: 3,
    rejected: 1,
    duplicates: 1,
    vehicles: [
      {
        vin: "SHORT/52#",
        stockNumber: "FIRST",
        detailsUrl: "https://wrenchapart.com/vehicle-info/SHORT%2F52%23",
      },
    ],
  });
});
