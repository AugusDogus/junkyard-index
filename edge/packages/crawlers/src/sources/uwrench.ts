import { YardService, readHtmlTable } from "../engine/public.ts";
import {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  createVinplusTwoListSource,
  defaultVinplusToVehicle,
  vinplusMalformedRows,
} from "../platforms/vinplus.ts";

const ORIGIN = "https://uwrenchandsave.com";
const INVENTORY_URL = `${ORIGIN}/inventory/`;
const STOCK_RE = /^STK\d{6}$/u;
const BURNT_RE = /^burn(?:t|ed)$/iu;

const HEADERS = [
  "year",
  "make",
  "model",
  "color",
  "engine",
  "stock#",
  "vehicle row",
  "date set in yard",
] as const;

export const UWRENCH_SOURCE = createVinplusTwoListSource({
  source: "uwrench",
  baseUrl: ORIGIN,
  operatorId: "tri_state_u_wrench_and_save",
  stockPattern: STOCK_RE,
  contactFields: ["phone"],
  yards: [
    {
      locationId: null,
      vendorName: "Tri-State U-Wrench and Save",
      appUrl: `${VINPLUS_APP_ORIGIN}/parts/uwrench`,
      configUrl: `${VINPLUS_API}/api/yard-info/uwrench`,
      inventoryUrl: INVENTORY_URL,
      yard: {
        code: "uwrench",
        name: "Tri-State U-Wrench and Save",
        operator: "Tri-State U-Wrench and Save",
        address: "3310 Old Cape Rd",
        city: "Jackson",
        state: "MO",
        stateName: "Missouri",
        postalCode: "63755",
        phone: "573-987-3322",
        email: "info@uwrenchandsave.com",
        lat: 37.3637585,
        lng: -89.6281433,
        websiteUrl: INVENTORY_URL,
        service: YardService.resolve("uwrench", "uwrench"),
        initialMinimumCount: 1,
      },
      parseInventoryEntry: (html) => {
        const table = readHtmlTable(html, { requiredHeaders: HEADERS });

        if (table === null || !table.complete) {
          throw new Error("Tri-State U-Wrench inventory table missing or incomplete.");
        }

        return {
          kind: "rows",
          rows: [
            ...table.rows.map((row) => {
              const stockText = row["stock#"]?.text ?? "";
              const stock = STOCK_RE.test(stockText) ? stockText : null;
              const colorText = row.color?.text ?? null;

              return {
                stock,
                year: /^\d{4}$/u.test(row.year?.text ?? "") ? Number(row.year?.text) : null,
                make: row.make?.text ?? "",
                model: row.model?.text ?? "",
                color: colorText !== null && !BURNT_RE.test(colorText) ? colorText : null,
                engine: row.engine?.text,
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
  toVehicle: (row, yard) =>
    defaultVinplusToVehicle(
      "uwrench",
      {
        ...row,
        native: {
          ...row.native,
          availableDate: row.apiMatch?.availableDate ?? null,
          imageUrl: null,
        },
      },
      yard,
    ),
});
