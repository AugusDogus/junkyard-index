import { YardService, readHtmlTable } from "../engine/public.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  createVinplusTwoListSource,
  defaultVinplusToVehicle,
  vinplusMalformedRows,
} from "../platforms/vinplus.ts";

const ORIGIN = "https://www.jolietupullit.com";
const INVENTORY_URL = `${ORIGIN}/inventory`;
const STOCK_RE = /^STK\d{6}$/u;
const BURNT_RE = /^burn(?:t|ed)$/iu;

const HEADERS = ["year", "make", "model", "stock#", "vehicle row", "date set in yard"] as const;

export const JOLIET_SOURCE = createVinplusTwoListSource({
  source: "joliet",
  baseUrl: ORIGIN,
  operatorId: "joliet_u_pull_it",
  stockPattern: STOCK_RE,
  contactFields: ["phone"],
  yards: [
    {
      locationId: null,
      vendorName: "Joliet U-Pull-It",
      appUrl: `${VINPLUS_APP_ORIGIN}/parts/joliet`,
      configUrl: `${VINPLUS_API}/api/yard-info/joliet`,
      inventoryUrl: INVENTORY_URL,
      yard: {
        code: "joliet",
        name: "Joliet U-Pull-It",
        operator: "Joliet U-Pull-It",
        address: "1014 E. Washington Street",
        city: "Joliet",
        state: "IL",
        stateName: "Illinois",
        postalCode: "60433",
        phone: "815-723-3011",
        email: "jolietupullit@gmail.com",
        lat: 41.5224678,
        lng: -88.0560742,
        websiteUrl: INVENTORY_URL,
        service: YardService.resolve("joliet", "joliet"),
        initialMinimumCount: 1,
      },
      parseInventoryEntry: (html) => {
        const table = readHtmlTable(html, { requiredHeaders: HEADERS });

        if (table === null || !table.complete) {
          throw new Error("Joliet inventory table missing or incomplete.");
        }

        return {
          kind: "rows",
          rows: [
            ...table.rows.map((row) => {
              const stockText = row["stock#"]?.text ?? "";
              const stock = STOCK_RE.test(stockText) ? stockText : null;

              return {
                stock,
                year: /^\d{4}$/u.test(row.year?.text ?? "") ? Number(row.year?.text) : null,
                make: row.make?.text ?? "",
                model: row.model?.text ?? "",
                row: row["vehicle row"]?.text,
                invalidReason: stock === null ? "Invalid or missing stock number." : undefined,
              };
            }),
            ...vinplusMalformedRows(table.malformedRows),
          ],
        };
      },
    },
  ],
  toVehicle: (row, yard) => {
    const apiColor = row.apiMatch?.color ?? null;

    return defaultVinplusToVehicle(
      "joliet",
      {
        ...row,
        native: {
          ...row.native,
          make: row.api.make ?? row.native.make,
          model: row.api.model ?? row.native.model,
          color: apiColor !== null && !BURNT_RE.test(apiColor) ? apiColor : null,
          row: row.apiMatch?.row ?? row.native.row,
          availableDate: row.apiMatch?.availableDate ?? null,
          imageUrl: null,
          engine: null,
        },
      },
      yard,
    );
  },
});
