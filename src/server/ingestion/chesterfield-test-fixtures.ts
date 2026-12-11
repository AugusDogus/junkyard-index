import type { ChesterfieldRecord } from "./chesterfield-parser";

const signed = (pur: string) =>
  Buffer.from(
    JSON.stringify({
      _rails: { pur, message: "native-test-" + pur, exp: null },
    }),
  ).toString("base64url") +
  "--" +
  "a".repeat(40);
export const chesterfieldRecord: ChesterfieldRecord = {
  yard: "Fort Lee",
  make: "HONDA",
  model: "Accord",
  year: "1990",
  color: "GOLD",
  body: "Sedan",
  engine: "2.2L 4cyl",
  position: "Import 13 F",
  arrivalDate: "10/20/2026",
  stock: "000000085373",
  vin: "1HGCB7669LA067658",
  images: [
    "https://api.yardsmartapp.com/rails/active_storage/representations/redirect/" +
      signed("blob_id") +
      "/" +
      signed("variation") +
      "/image.jpg",
  ],
};

/**
 * Live /newest-cars row captured 2026-11-19. Its make (AMC) is absent from the
 * native search make directory, so no make/model query can return it.
 */
export const chesterfieldOffDirectoryRecord: ChesterfieldRecord = {
  yard: "Richmond",
  make: "AMC",
  model: "RAMBLER",
  year: "1963",
  color: "BLUE",
  body: "Unknown",
  engine: "",
  position: "Chrysler 9 C",
  arrivalDate: "11/18/2026",
  stock: "000000086897",
  vin: "G246747",
  images: [],
};

/**
 * Live /newest-cars row captured 2026-12-11 (photos omitted). Its year is
 * below the native form's 1962 minimum, yet a search with BeginYear 1947 or
 * lower returns it.
 */
export const chesterfieldBelowFormMinimumRecord: ChesterfieldRecord = {
  yard: "Richmond",
  make: "CHEVROLET",
  model: "Stylemaster",
  year: "1947",
  color: "BLACK",
  body: "4 DOOR/SEDAN",
  engine: "3.5L 6cyl",
  position: "GM 7 A",
  arrivalDate: "12/10/2026",
  stock: "000000087966",
  vin: "14EKL64219",
  images: [],
};

/**
 * Live search 300/5144 rows captured 2026-12-11 (photos omitted): one VIN
 * listed at two yards. Prod's published Fort Lee listing is stock 87608, so
 * by native position the later Richmond arrival is stock 86908.
 */
export const chesterfieldCrossYardVinPair: readonly [
  ChesterfieldRecord,
  ChesterfieldRecord,
] = [
  {
    yard: "Richmond",
    make: "DODGE",
    model: "Grand Caravan",
    year: "2012",
    color: "SILVER",
    body: "Minivan",
    engine: "3.6L 6cyl",
    position: "Chrysler 1 F",
    arrivalDate: "12/9/2026",
    stock: "000000086908",
    vin: "2C4RDGCG6CR280515",
    images: [],
  },
  {
    yard: "Fort Lee",
    make: "DODGE",
    model: "Grand Caravan",
    year: "2012",
    color: "GREY",
    body: "Minivan",
    engine: "3.6L 6cyl",
    position: "Chrysler 4 F",
    arrivalDate: "11/27/2026",
    stock: "000000087608",
    vin: "2C4RDGCG6CR280515",
    images: [],
  },
];

export function chesterfieldPage(
  records: ChesterfieldRecord[] = [chesterfieldRecord],
  options: {
    token?: string;
    makeId?: string;
    tableCount?: 1 | 3;
    /** Years a search response echoes; other pages show the published bounds. */
    years?: { begin: string; end: string };
    extraMakes?: { id: string; label: string }[];
  } = {},
): string {
  const makeId = options.makeId ?? "298";
  const makes = [
    { id: "298", label: "HONDA" },
    { id: "287", label: "FORD" },
    ...(options.extraMakes ?? []),
  ];
  const makeName = makes.find((make) => make.id === makeId)?.label ?? "FORD";
  const years = options.years ?? { begin: "1962", end: "2026" };
  const form = `<form id="basic-search-form" method="post">
  <select id="selected-make"><option value="${makeId}">${makeName}</option>${makes.map((make) => `<option value="${make.id}">${make.label}</option>`).join("")}</select>
  <select id="selected-model"><option selected value="${makeId === "298" ? "5017" : "9001"}">${makeId === "298" ? "Accord" : "F-150"}</option></select>
  <input name="BasicSearch.BeginYear" min="1962" max="2026" value="${years.begin}">
  <input name="BasicSearch.EndYear" min="1962" max="2026" value="${years.end}">
  <input name="__RequestVerificationToken" value="${options.token ?? "public-test-state-1"}"></form>`;
  const headers = [
    "Pics",
    "Store",
    "Make",
    "Model",
    "Year",
    "Color",
    "Body",
    "Engine",
    "Yard Row",
    "Set",
  ]
    .map((h) => `<th>${h}</th>`)
    .join("");
  const rows = records
    .map(
      (r) =>
        `<tr><td><button data-target="#${r.make}${r.vin}">Pics</button></td>${[r.yard, r.make, r.model, r.year, r.color, r.body, r.engine, r.position, r.arrivalDate].map((f) => `<td>${f}</td>`).join("")}</tr>`,
    )
    .join("");
  const table = `<table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table>`;
  const modals = records
    .map(
      (r) =>
        `<div class="modal fade" id="${r.make}${r.vin}"><div class="modal-content"><h5 class="modal-title">Images for Stock# ${r.stock}</h5>${r.images.map((src) => `<img class="yard-veh-img" src="${src}">`).join("")}</div></div>`,
    )
    .join("");
  return `<html><body>${form}${table.repeat(options.tableCount ?? 1)}${records.length ? "" : "<h2>Sorry, there aren&#x27;t any matches in our current yard vehicle inventory.</h2>"}${modals}</body></html>`;
}
