import {
  YardService,
  readHtmlTable,
  readSelectOptions,
  type HtmlTableCell,
} from "../engine/public.ts";
import {
  createVinplusTwoListSource,
  vinplusMalformedRows,
  vinplusUsSlashDate,
} from "../platforms/vinplus.ts";

const HEADERS = [
  "year",
  "make",
  "model",
  "color",
  ["reference", "ref"],
  "row",
  "arrival date",
  ["image", "photo"],
] as const;

const SITES = [
  {
    origin: "https://pickerstxk.com",
    photoDir: "PickersInventoryPhotos",
    address: "5512 E 9th Street",
    city: "Texarkana",
    state: "AR",
    postalCode: "71854",
    phone: "870-772-1880",
    lat: 33.42952,
    lng: -93.97398,
  },
  {
    origin: "https://pickerslongview.com",
    photoDir: "PickersLongviewPhotos",
    address: "5910 W Marshall Ave",
    city: "Longview",
    state: "TX",
    postalCode: "75604",
    phone: "903-459-4470",
    lat: 32.512129240164,
    lng: -94.829516480918,
  },
  {
    origin: "https://pickersreno.com",
    photoDir: "PickersRenoInventoryPhotos",
    address: "7090 Lamar Rd",
    city: "Reno",
    state: "TX",
    postalCode: "75462",
    phone: "888-402-3829",
    lat: 33.663280126385,
    lng: -95.454935610305,
  },
] as const;

function readPhotoStock(cell: HtmlTableCell | undefined, origin: string, dir: string) {
  const re = new RegExp(`^/${dir}/(STK\\d{6})\\.jpg$`, "u");
  let hit: { readonly stock: string; readonly url: string } | null = null;

  for (const raw of [...(cell?.hrefs ?? []), ...(cell?.srcs ?? [])]) {
    const u = URL.parse(raw, `${origin}/Home/Inventory`);
    const stock = u?.origin === origin && !u.username ? re.exec(u.pathname)?.[1] : undefined;

    if (u === null || stock === undefined) continue;

    if (hit !== null && hit.stock !== stock) return null;

    hit ??= { stock, url: u.href };
  }

  return hit;
}

export const PICKERS_SOURCE = createVinplusTwoListSource({
  source: "pickers",
  baseUrl: "https://pickerstxk.com",
  operatorId: "tri_state_iron_metal",
  stockPattern: /^STK\d{6}$/u,
  contactFields: ["phone"],
  yards: SITES.map(({ origin, photoDir, ...geo }) => {
    const code = `pickers-${geo.city.toLowerCase()}`;
    const inventoryUrl = `${origin}/Home/Inventory`;

    return {
      locationId: code.replaceAll("-", "_"),
      vendorName: `Pickers ${geo.city}`,
      inventoryUrl,
      yard: {
        ...geo,
        code,
        name: `Pickers Self-Service Auto Parts${geo.city === "Texarkana" ? "" : ` ${geo.city}`}`,
        operator: "Tri-State Iron & Metal",
        stateName: geo.state === "AR" ? "Arkansas" : "Texas",
        email: null,
        websiteUrl: inventoryUrl,
        service: YardService.resolve("pickers", code),
        initialMinimumCount: 1,
      },
      parseInventoryEntry: (html) => {
        const makes = readSelectOptions(html, "VehicleMake");

        if (makes === null || !makes.complete || makes.options.length === 0)
          throw new Error(`Pickers make list missing or incomplete for ${code}.`);

        return {
          kind: "pages",
          pages: makes.options.map((make) => ({
            keySuffix: make,
            url: inventoryUrl,
            method: "POST",
            contentType: "application/x-www-form-urlencoded",
            body: new URLSearchParams({ VehicleMake: make, VehicleModel: "" }).toString(),
          })),
        };
      },
      parseRosterPage: (html) => {
        const table = readHtmlTable(html, { requiredHeaders: HEADERS });

        if (table === null || !table.complete)
          throw new Error(`Pickers inventory table missing or incomplete for ${code}.`);

        return [
          ...table.rows.map((row) => {
            const photo = readPhotoStock(row.image, origin, photoDir);

            return {
              stock: photo?.stock ?? null,
              year: /^\d{4}$/u.test(row.year?.text ?? "") ? Number(row.year?.text) : null,
              make: row.make?.text ?? "",
              model: row.model?.text ?? "",
              color: row.color?.text,
              row: row.row?.text,
              availableDate: vinplusUsSlashDate(row["arrival date"]?.text ?? null),
              imageUrl: photo?.url ?? null,
              pricesUrl: `${origin}/Home/PartPrices`,
              engine: row.reference?.text,
              invalidReason: photo === null ? "Missing or conflicting stock photo." : undefined,
            };
          }),
          ...vinplusMalformedRows(table.malformedRows),
        ];
      },
    };
  }),
});
