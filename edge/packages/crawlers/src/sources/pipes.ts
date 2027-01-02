import {
  YardService,
  readHtmlTable,
  readSelectOptions,
  type HtmlTableCell,
} from "../engine/public.ts";
import {
  VINPLUS_APP_ORIGIN,
  createVinplusTwoListSource,
  defaultVinplusToVehicle,
  vinplusMalformedRows,
  vinplusOptionalText,
} from "../platforms/vinplus.ts";

const ORIGIN = "https://www.pipesupullit.net";
const INVENTORY_URL = `${ORIGIN}/Home/Inventory`;
const ENGINE_RE = /^[LVHIBW]\d{1,2},\s*\d+(?:\.\d+)?L(?:;\s*(?:SOHC|DOHC))?;?$/iu;

const HEADERS = [
  "year",
  "make",
  "model",
  "color",
  "reference",
  "row",
  "arrival date",
  "photo",
] as const;

function readPhotoStock(cell: HtmlTableCell | undefined) {
  let hit: { readonly stock: string; readonly url: string } | null = null;

  for (const raw of [...(cell?.hrefs ?? []), ...(cell?.srcs ?? [])]) {
    const u = URL.parse(raw, INVENTORY_URL);

    const stock =
      u !== null && u.origin === ORIGIN && !u.username && !u.password && !u.search && !u.hash
        ? /^\/PipesPhotos\/(STK\d{6})\.jpg$/u.exec(u.pathname)?.[1]
        : undefined;

    if (u === null || stock === undefined) continue;

    if (hit !== null && hit.stock !== stock) return null;

    hit ??= { stock, url: u.href };
  }

  return hit;
}

export const PIPES_SOURCE = createVinplusTwoListSource({
  source: "pipes",
  baseUrl: ORIGIN,
  operatorId: "tri_state_iron_metal",
  stockPattern: /^STK\d{6}$/u,
  contactFields: ["phone"],
  yards: [
    {
      locationId: "pipes_shreveport",
      vendorName: "Pipes Shreveport",
      appUrl: `${VINPLUS_APP_ORIGIN}/parts/pipes-shreveport`,
      inventoryUrl: INVENTORY_URL,
      inventoryRequest: {
        method: "POST",
        contentType: "application/x-www-form-urlencoded",
        body: new URLSearchParams({ VehicleMake: "", VehicleModel: "" }).toString(),
      },
      yard: {
        code: "shreveport",
        name: "Pipes U-Pull-It",
        operator: "Pipes U-Pull-It",
        address: "806 Aero Drive",
        city: "Shreveport",
        state: "LA",
        stateName: "Louisiana",
        postalCode: "71107",
        phone: "318-222-9547",
        email: null,
        lat: 32.5299208,
        lng: -93.773648,
        websiteUrl: INVENTORY_URL,
        service: YardService.resolve("pipes", "shreveport"),
        initialMinimumCount: 1,
      },
      parseInventoryEntry: (html) => {
        const makes = readSelectOptions(html, "VehicleMake");

        if (makes === null || !makes.complete || makes.options.length === 0) {
          throw new Error("Pipes make list missing or incomplete.");
        }

        return {
          kind: "pages",
          pages: makes.options.map((make) => ({
            keySuffix: make,
            url: INVENTORY_URL,
            method: "POST",
            contentType: "application/x-www-form-urlencoded",
            body: new URLSearchParams({ VehicleMake: make, VehicleModel: "" }).toString(),
          })),
        };
      },
      parseRosterPage: (html) => {
        const table = readHtmlTable(html, { requiredHeaders: HEADERS });

        if (table === null || !table.complete) {
          throw new Error("Pipes inventory table missing or incomplete.");
        }

        return [
          ...table.rows.map((row) => {
            const photo = readPhotoStock(row.photo);
            const ref = vinplusOptionalText(row.reference?.text);

            return {
              stock: photo?.stock ?? null,
              year: /^\d{4}$/u.test(row.year?.text ?? "") ? Number(row.year?.text) : null,
              make: row.make?.text ?? "",
              model: row.model?.text ?? "",
              color: row.color?.text,
              row: row.row?.text,
              imageUrl: photo?.url ?? null,
              engine: ref !== null && ENGINE_RE.test(ref) ? ref : null,
              invalidReason: photo === null ? "Missing or conflicting stock photo." : undefined,
            };
          }),
          ...vinplusMalformedRows(table.malformedRows),
        ];
      },
    },
  ],
  toVehicle: (row, yard) =>
    defaultVinplusToVehicle(
      "pipes",
      {
        ...row,
        native: {
          ...row.native,
          availableDate: row.apiMatch?.availableDate ?? row.native.availableDate,
        },
      },
      yard,
    ),
});
