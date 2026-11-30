import { createHash } from "node:crypto";
import { chesterfieldStageOrigin } from "./chesterfield-storage.ts";
import { fixtureImage } from "./chesterfield-image.ts";
import { CHESTERFIELD_YARDS } from "../../src/chesterfield/yard.ts";

export const queries = 2138;
export const pageBytes = 70_323_440;
export const largestPage = 462_362;
export const photos = 2226;
export const photoBytes = 126_756_132;
export const largestPhoto = 326_734;
const observed = 2244;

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
];

const branches = ["Richmond", "Fort Lee", "Southside"] as const;

const plan = [
  { through: 1027, accepted: 1026, photos: 1018 },
  { through: 1619, accepted: 591, photos: 589 },
  { through: 2244, accepted: 620, photos: 619 },
];

const date = "11/12/2026";

function allocated(index: number, count: number, total: number, maximum: number) {
  if (index === 0) return maximum;
  const rest = total - maximum;

  return Math.floor(rest / (count - 1)) + (index <= rest % (count - 1) ? 1 : 0);
}

export function fixtureDonor(id: number) {
  const yardIndex = plan.findIndex((yard) => id < yard.through);

  const yard = branches[yardIndex],
    bounds = plan[yardIndex];

  if (id < 0 || !yard || !bounds) throw new Error("Unknown fixture donor.");
  const offset = plan[yardIndex - 1]?.through ?? 0;
  const ordinal = id - offset;
  const accepted = ordinal < bounds.accepted;

  const photo =
    ordinal < bounds.photos
      ? ordinal + plan.slice(0, yardIndex).reduce((total, v) => total + v.photos, 0)
      : null;

  const query = id < 175 ? 0 : 4 * Math.ceil(((id + 1 - 175) * 534) / (observed - 175));
  const makeId = Math.floor((query * 73) / queries) + 1;
  const make = "MAKE" + makeId;
  const model = "Model " + (query + 1);
  const vin = accepted ? "1SYNTH" + String(id).padStart(11, "0") : "INVALID" + id;
  const stock = String(id + 1).padStart(12, "0");

  return { id, yard, stock, vin, make, model, photo, accepted };
}

function signature(message: string, pur: "blob_id" | "variation") {
  return (
    Buffer.from(JSON.stringify({ _rails: { message, pur } })).toString("base64url") +
    "--" +
    "0".repeat(40)
  );
}

function catalogTable(ids: readonly number[]) {
  let rows = "",
    dialogs = "";

  for (const id of ids) {
    const { yard, make, model, stock, vin, photo } = fixtureDonor(id);
    const modal = make + vin;
    const button = '<button data-target="#' + modal + '">Photos</button>';

    const cells = [
      button,
      yard,
      make,
      model,
      "2010",
      id < 68 ? "Unspecified" : "RED",
      "Sedan",
      "2.4 L",
      id === 70 ? "Unknown" : "R4",
      date,
    ];

    rows += "<tr>" + cells.map((c) => "<td>" + c + "</td>").join("") + "</tr>";

    const photoUrl =
      photo === null
        ? ""
        : "https://api.yardsmartapp.com/rails/active_storage/representations/redirect/" +
          signature(String(photo), "blob_id") +
          "/" +
          signature("fixture", "variation") +
          "/car.png";

    dialogs +=
      '<div class="modal" id="' +
      modal +
      '"><h5 class="modal-title">Images for Stock# ' +
      stock +
      "</h5>" +
      (photoUrl ? '<img src="' + photoUrl + '" class="yard-veh-img">' : "") +
      "</div>";
  }

  return (
    "<table><thead><tr>" +
    headers.map((h) => "<th>" + h + "</th>").join("") +
    "</tr></thead><tbody>" +
    rows +
    "</tbody></table>" +
    dialogs +
    (ids.length ? "" : "<h2>there aren't any matches in our current yard vehicle inventory</h2>")
  );
}

function form(make: number, model: number) {
  const option = (id: number, label: string, selected: boolean) =>
    '<option value="' + id + '"' + (selected ? " selected" : "") + ">" + label + "</option>";

  const makes = Array.from({ length: 73 }, (_, i) =>
    option(i + 1, "MAKE" + (i + 1), i + 1 === make),
  ).join("");

  const first = Math.ceil(((make - 1) * queries) / 73);
  const end = Math.ceil((make * queries) / 73);

  const models = Array.from({ length: end - first }, (_, i) =>
    option(first + i + 1, "Model " + (first + i + 1), first + i + 1 === model),
  ).join("");

  return (
    '<form id="basic-search-form" method="post"><select id="selected-make">' +
    makes +
    '</select><select id="selected-model">' +
    models +
    '</select><input name="BasicSearch.BeginYear" min="1962" max="2026" value="1962"><input name="BasicSearch.EndYear" min="1962" max="2026" value="2026"><input name="__RequestVerificationToken" value="synthetic"></form>'
  );
}

const range = (start: number, end: number) =>
  Array.from({ length: end - start }, (_, i) => i + start);

function nativePage(i: number) {
  const k = i / 4;

  const ids =
    i === 0
      ? range(0, 175)
      : i === 1
        ? range(0, 25)
        : Number.isInteger(k)
          ? range(
              175 + Math.floor(((k - 1) * (observed - 175)) / 534),
              175 + Math.floor((k * (observed - 175)) / 534),
            )
          : [];

  const body = "<html>" + form(Math.floor((i * 73) / queries) + 1, i + 1) + catalogTable(ids);
  const length = allocated(i, queries, pageBytes, largestPage);

  // Model application chrome with ASCII bytes around the actual parsed form and rows.
  return new TextEncoder().encode(body + " ".repeat(length - body.length - 7) + "</html>");
}

const addresses = Object.values(CHESTERFIELD_YARDS)
  .map(
    (y) =>
      "<address>" +
      y.address +
      ", " +
      y.city +
      ", VA " +
      y.postalCode +
      '<a href="tel:' +
      y.phone +
      '">Contact</a><a href="https://www.google.com/maps/place/fixture/!3d' +
      y.lat +
      "!4d" +
      y.lng +
      '">Map</a></address>',
  )
  .join("");

function fixturePhotoSize(i: number) {
  return allocated(i, photos, photoBytes, largestPhoto);
}

function receipt(body: Uint8Array, mime: string) {
  const data = Buffer.from(body);

  return new Response(data, {
    headers: {
      "content-type": mime,
      "x-body-bytes": String(data.length),
      "x-sha256": createHash("sha256").update(data).digest("hex"),
    },
  });
}

export async function chesterfieldOrigin(
  request: Request,
  native: (request: Request) => Promise<Response> = chesterfieldNativeOrigin,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const [, source, route] = pathname.split("/");

  if (source !== "chesterfield") return new Response(null, { status: 404 });

  if (route === "state") return chesterfieldStageOrigin(request, native);
  const scopedRun = request.headers.get("x-stage-run");

  if (scopedRun !== null) {
    const stageUrl =
      "https://fixture.invalid/chesterfield/state/" +
      scopedRun +
      "/" +
      request.headers.get("x-stage-ordinal") +
      "/native/" +
      pathname.slice("/chesterfield/".length);

    return chesterfieldStageOrigin(new Request(stageUrl, { headers: request.headers }), native);
  }

  return native(request);
}

export async function chesterfieldNativeOrigin(request: Request): Promise<Response> {
  const [, source, route, key] = new URL(request.url).pathname.split("/");

  if (source !== "chesterfield") return new Response(null, { status: 404 });
  const id = Number(key);

  if (route === "page" && Number.isInteger(id) && id >= 0 && id < queries)
    return receipt(nativePage(id), "text/html");

  if (route === "photo" && Number.isInteger(id) && id >= 0 && id < photos) {
    return receipt(fixtureImage(id, fixturePhotoSize(id)), "image/png");
  }

  if (route === "session") return new Response("<html>" + form(1, 1) + addresses + "</html>");

  if (route === "newest")
    return new Response(
      "<html>" + [0, 1027, 1619].map((n) => catalogTable(range(n, n + 40))).join("") + "</html>",
    );

  if (route === "models" && id >= 1 && id <= 73)
    return new Response("<html>" + form(id, Math.ceil(((id - 1) * queries) / 73) + 1) + "</html>");

  return new Response(null, { status: 404 });
}
