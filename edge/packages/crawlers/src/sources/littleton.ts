import { YardService, readHtmlTable } from "../engine/public.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  createVinplusTwoListSource,
  defaultVinplusToVehicle,
  vinplusMalformedRows,
} from "../platforms/vinplus.ts";

const ORIGIN = "https://littletonupullit.com";
const INVENTORY_URL = `${ORIGIN}/vehicle-inventory`;
const EMBED_URL = `${VINPLUS_APP_ORIGIN}/parts/littleton`;
const STOCK_RE = /^STK\d{6}$/u;
const BURNT_RE = /^burn(?:t|ed)$/iu;

const HEADERS = ["year", "make", "model", "stock#", "vehicle row", "date set in yard"] as const;

export const LITTLETON_SOURCE = createVinplusTwoListSource({
  source: "littleton",
  baseUrl: ORIGIN,
  operatorId: "littleton_u_pull_it",
  stockPattern: STOCK_RE,
  verifyNativePhone: false,
  yards: [
    {
      locationId: null,
      vendorName: "Littleton U-Pull-It",
      appUrl: EMBED_URL,
      configUrl: `${VINPLUS_API}/api/yard-info/littleton`,
      inventoryUrl: INVENTORY_URL,
      yard: {
        code: "littleton",
        name: "Littleton U-Pull-It",
        operator: "Littleton U-Pull-It",
        address: "8571 US Hwy. 85 N",
        city: "Littleton",
        state: "CO",
        stateName: "Colorado",
        postalCode: "80125",
        phone: "303-791-1380",
        email: "Rigo@upullits.com",
        lat: 39.48691,
        lng: -104.99796,
        websiteUrl: INVENTORY_URL,
        service: YardService.resolve("littleton", "littleton"),
        initialMinimumCount: 1,
      },
      parseInventoryEntry: (html) => {
        if (!html.includes(EMBED_URL)) {
          throw new Error("Littleton official VinPlus destination missing.");
        }

        const table = readHtmlTable(html, { requiredHeaders: HEADERS });

        if (table === null || !table.complete) {
          throw new Error("Littleton inventory table missing or incomplete.");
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
      "littleton",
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
