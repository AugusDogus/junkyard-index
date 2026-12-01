import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const yards = [
  {
    code: "Richmond",
    city: "Richmond",
    address: "5111 Old Midlothian Tpke",
    postal: "23224",
    phone: "+18042335481",
    lat: 37.5070309,
    lng: -77.4922793,
  },
  {
    code: "Fort Lee",
    city: "Prince George",
    address: "4855 Puddledock Rd",
    postal: "23875",
    phone: "+18047329253",
    lat: 37.2468736,
    lng: -77.3669944,
  },
  {
    code: "Southside",
    city: "Midlothian",
    address: "12910 Genito Rd",
    postal: "23112",
    phone: "+18047440716",
    lat: 37.4510689,
    lng: -77.6318571,
  },
] as const;

function vehicle(yard: (typeof yards)[number], index: number, availableDate: string) {
  return {
    source: "chesterfield",
    vin: "TEST" + String(index).padStart(13, "0"),
    year: 2012,
    make: "Honda",
    model: index <= 352 ? "Accord" : "Civic",
    color: "Blue",
    stockNumber: String(index).padStart(12, "0"),
    imageUrl: null,
    availableDate,
    locationCode: yard.code,
    locationName: "Chesterfield Auto Parts " + yard.code,
    locationCity: yard.city,
    state: "Virginia",
    stateAbbr: "VA",
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: "A1",
    space: null,
    detailsUrl: "https://chesterfieldauto.com/search-our-inventory-by-location",
    partsUrl: null,
    pricesUrl: null,
    engine: "2.4L",
    trim: null,
    transmission: null,
  };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const headings = [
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
];

function table(rows: readonly ReturnType<typeof vehicle>[], date: string) {
  const contents = rows.map((v) => {
    const button = '<button data-target="#HONDA' + v.vin + '">View</button>';

    const cells = [
      button,
      v.locationCode,
      "HONDA",
      v.model,
      "2012",
      "blue",
      "Sedan",
      "2.4L",
      "A1",
      date,
    ];

    return "<tr>" + cells.map((cell) => "<td>" + cell + "</td>").join("") + "</tr>";
  });

  const dialogs = rows.map(
    (v) =>
      '<div class="modal" id="HONDA' +
      v.vin +
      '"><h5 class="modal-title">Images for Stock# ' +
      v.stockNumber +
      "</h5></div>",
  );

  return (
    "<table><thead><tr>" +
    headings.map((h) => "<th>" + h + "</th>").join("") +
    "</tr></thead><tbody>" +
    contents.join("") +
    "</tbody></table>" +
    dialogs.join("")
  );
}

function form(selected: "5017" | "5018") {
  const choices = [
    ["5017", "Accord"],
    ["5018", "Civic"],
  ].map(
    ([id, label]) =>
      '<option value="' +
      id +
      '"' +
      (id === selected ? " selected" : "") +
      ">" +
      label +
      "</option>",
  );

  return (
    '<form id="basic-search-form" method="POST"><select id="selected-make"><option selected value="298">HONDA</option></select>' +
    '<select id="selected-model">' +
    choices.join("") +
    "</select>" +
    '<input name="BasicSearch.BeginYear" min="1962" max="2026" value="1962">' +
    '<input name="BasicSearch.EndYear" min="1962" max="2026" value="2026">' +
    '<input name="__RequestVerificationToken" value="synthetic"></form>'
  );
}

export async function writeChesterfieldFixturePage(root: string, html: string) {
  const receipt = { bytes: Buffer.byteLength(html), sha256: digest(html) };
  await writeFile(join(root, "native", receipt.sha256 + ".html.gz"), gzipSync(html), {
    mode: 0o600,
    flag: "wx",
  });

  return receipt;
}

/** Materialize native responses from known synthetic donors, without invoking the candidate parser. */
export async function writeChesterfieldArchiveFixture(
  root: string,
  asOfMs = Date.UTC(2026, 11, 1, 12),
) {
  await mkdir(root, { mode: 0o700, recursive: true });
  await mkdir(join(root, "native"), { mode: 0o700 });
  await mkdir(join(root, "photo"), { mode: 0o700 });
  const day = new Date(asOfMs).toISOString().slice(0, 10);
  const date = day.slice(5, 7) + "/" + day.slice(8, 10) + "/" + day.slice(0, 4);

  const expectedVehicles = Array.from({ length: 235 }, (_, group) =>
    yards.map((yard, slot) => vehicle(yard, 3 * group + slot + 1, day + "T00:00:00.000Z")),
  )
    .flat()
    .slice(0, 703);

  const controls = expectedVehicles.slice(0, 3);

  const footer = yards
    .map(
      (y) =>
        "<address>" +
        y.address +
        ", " +
        y.city +
        ", VA " +
        y.postal +
        '<a href="tel:' +
        y.phone +
        '">Phone</a><a href="https://www.google.com/maps/place/fixture/!3d' +
        y.lat +
        "!4d" +
        y.lng +
        '">Map</a></address>',
    )
    .join("");

  const opening = await writeChesterfieldFixturePage(
    root,
    "<html>" + form("5017") + footer + "</html>",
  );

  const models = await writeChesterfieldFixturePage(root, "<html>" + form("5017") + "</html>");

  const newest = await writeChesterfieldFixturePage(
    root,
    "<html>" + controls.map((v) => table([v], date)).join("") + "</html>",
  );

  // Each real native query must contain fewer than 500 rows.
  const accord = await writeChesterfieldFixturePage(
    root,
    "<html>" + form("5017") + table(expectedVehicles.slice(0, 352), date) + "</html>",
  );

  const civic = await writeChesterfieldFixturePage(
    root,
    "<html>" + form("5018") + table(expectedVehicles.slice(352), date) + "</html>",
  );

  const manifest = {
    catalog: {
      asOfMs,
      previousAcceptedCount: null,
      appOrigin: "https://fixture.invalid",
      directory: { lower: "1962", upper: "2026", makes: [{ id: "298", label: "HONDA" }] },
      queries: [
        { makeId: "298", modelId: "5017" },
        { makeId: "298", modelId: "5018" },
      ],
      controls: controls.map((v) => ({
        yard: v.locationCode,
        stock: v.stockNumber,
        identity: digest(
          JSON.stringify([v.locationCode, v.stockNumber, v.vin, "2012", "HONDA", v.model]),
        ),
      })),
    },
    opening: { "298": opening },
    models: { "298": models },
    newest,
    pages: { "298/5017": accord, "298/5018": civic },
    photos: {},
  };

  const content = JSON.stringify(manifest);
  await writeFile(join(root, "manifest.json"), content, { mode: 0o600, flag: "wx" });

  return {
    manifest,
    manifestSha256: digest(content),
    expectedVehicles,
    expectedYardCounts: { Richmond: 235, "Fort Lee": 234, Southside: 234 },
    newestFile: join(root, "native", newest.sha256 + ".html.gz"),
  };
}
