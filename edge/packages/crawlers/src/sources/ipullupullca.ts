import * as Engine from "../engine/public.ts";
import {
  parseCsvObjects,
  parseIsoCalendarDate,
  parseValidVehicleYear,
} from "../platforms/csv-inventory.ts";

const ORIGIN = "https://ipullupullcanada.ca";
const EXPORT_URL = `${ORIGIN}/edmonton.csv`;
const INVENTORY_URL = `${ORIGIN}/inventory-pricing/`;
const LOCATION_URL = `${ORIGIN}/edmonton/`;
const CODE = "edmonton";

const CSV_REQUIRED = [
  "Date Added",
  "Year",
  "Make",
  "Model",
  "VIN",
  "Stock#",
  "Yard",
  "Row",
  "Fresh Set",
] as const;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "iPull-uPull - Edmonton",
  operator: "iPull-uPull",
  address: "1201 76 Ave NW",
  city: "Edmonton",
  state: "AB",
  stateName: "Alberta",
  postalCode: "T6P 1P2",
  lat: 53.5114315,
  lng: -113.3661287,
  websiteUrl: LOCATION_URL,
  phone: "(780) 930-5622",
  email: null,
  service: Engine.YardService.resolve("ipullupullca", CODE),
  initialMinimumCount: 384,
};

export interface IPullUPullCaRow {
  readonly dateAdded: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly stock: string;
  readonly row: string;
}

export const IPULLUPULLCA_SOURCE: Engine.SourceDefinition<IPullUPullCaRow> = {
  source: "ipullupullca",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "csv-inventory",
    transport: "http",
    limits: {
      spacingMs: { value: 1_000, reason: "iPull-uPull Canada 1s request spacing." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "ipullupullca:edmonton-csv",
        kind: "listing",
        url: EXPORT_URL,
        expectedMime: "text/csv",
        yardCode: CODE,
      },
    ],
    initialState: undefined,
  }),
  read(_page, body) {
    const records = parseCsvObjects(body.body, {
      requiredHeaders: CSV_REQUIRED,
      requireTrailingNewline: true,
      trimHeaders: true,
      requireUniqueHeaders: true,
      maxRecordChars: 64 * 1024,
      maxRows: 20_000,
      minRows: 1,
    });

    const maxYear = new Date(body.fetchedAt).getUTCFullYear() + 1;
    const usable: Readonly<Record<string, string>>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const r of records) {
      if ((r.Yard ?? "").trim().toUpperCase() !== "EDMONTON") continue;

      const vin = Engine.inventoryVin(r.VIN ?? "", r.Year ?? "");
      const year = parseValidVehicleYear(r.Year ?? "", maxYear);

      if (
        vin === null ||
        year === null ||
        (r.Make ?? "").trim().length === 0 ||
        (r.Model ?? "").trim().length === 0
      ) {
        rejected.push({
          yardCode: CODE,
          vin,
          reason: "Invalid VIN, year, make, or model.",
          context: {
            stockNumber: (r["Stock#"] ?? "").trim() || null,
            partialVin: (r.VIN ?? "").trim() || null,
          },
        });
        continue;
      }

      usable.push(r);
    }

    if (usable.length === 0) {
      throw new Error("iPull-uPull Canada export contains no usable Edmonton vehicles.");
    }

    usable.sort(
      (a, b) =>
        (b["Date Added"] ?? "").trim().localeCompare((a["Date Added"] ?? "").trim()) ||
        (a["Stock#"] ?? "").trim().localeCompare((b["Stock#"] ?? "").trim()),
    );

    const cars: Engine.RawRowObservation<IPullUPullCaRow>[] = usable.map((r, idx) => ({
      yardCode: CODE,
      identityKey: Engine.inventoryVin(r.VIN ?? "", r.Year ?? "") ?? `row-${idx}`,
      row: {
        dateAdded: r["Date Added"] ?? "",
        year: r.Year ?? "",
        make: r.Make ?? "",
        model: r.Model ?? "",
        vin: r.VIN ?? "",
        stock: r["Stock#"] ?? "",
        row: r.Row ?? "",
      },
    }));

    return { cars, rejected };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVin(row.vin, row.year);
    const year = parseValidVehicleYear(row.year);
    const make = Engine.normalizeCanonicalMake(row.make);
    const model = row.model.trim();

    if (vin === null || year === null || make.length === 0 || model.length === 0) {
      return Engine.VehicleResult.rejected("Invalid VIN or YMM.", vin ?? undefined);
    }

    return Engine.VehicleResult.accepted({
      source: "ipullupullca",
      vin,
      year,
      make,
      model,
      color: null,
      stockNumber: row.stock.trim() || null,
      imageUrl: null,
      availableDate: parseIsoCalendarDate(row.dateAdded),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: row.row.trim() || null,
      space: null,
      detailsUrl: INVENTORY_URL,
      partsUrl: null,
      pricesUrl: INVENTORY_URL,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
