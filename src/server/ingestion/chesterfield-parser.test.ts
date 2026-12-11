import { expect, test } from "bun:test";
import {
  parseChesterfieldForm,
  parseChesterfieldInventory,
} from "./chesterfield-parser";

const form = `<form id="basic-search-form" method="post">
<select id="selected-make"><option value="298">HONDA</option><option value="287">FORD</option><option value="298">HONDA</option></select>
<select id="selected-model"><option selected value="5017">Accord</option><option value="5018">Civic</option></select>
<input name="BasicSearch.BeginYear" min="1962" max="2026" value="1962">
<input name="BasicSearch.EndYear" min="1962" max="2026" value="2026">
<input name="__RequestVerificationToken" value="public-form-test-state"></form>`;
const header =
  "<thead><tr>" +
  [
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
    .join("") +
  "</tr></thead>";
const row = `<tr><td><button data-target="#HONDA1HGCB7669LA067658">Pics</button></td><td>Fort Lee</td><td>HONDA</td><td>Accord</td><td>1990</td><td>GOLD</td><td>Sedan</td><td>2.2L\n4cyl</td><td>Import 13 F</td><td>10/20/2026</td></tr>`;
const table = `<table>${header}<tbody>${row}</tbody></table>`;
const modal = `<div class="modal fade" id="HONDA1HGCB7669LA067658"><div class="modal-dialog"><div class="modal-content"><div class="modal-header"><h5 class="modal-title">Images for Stock# 000000085373</h5></div><div class="modal-body"><img class="yard-veh-img" src="https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/published-signed-id/image.jpg?keep=1&amp;sig=2"></div></div></div></div>`;
const page = (body = table + modal) =>
  `<html><body>${form}${body}</body></html>`;
/** A search response echoes the submitted years, not the published bounds. */
const searched = (body?: string) =>
  page(body)
    .replace('value="1962"', 'value="1886"')
    .replace('value="2026"', 'value="2027"');

// Live search for CHEVROLET/Stylemaster with BeginYear 1886, captured
// 2026-12-11 and minimized: its 1947 donor is below the published 1962 minimum.
const belowFormMinimumSearch = `<html><body><form id="basic-search-form" method="post">
<select id="selected-make"><option value="291" selected="selected">CHEVROLET</option></select>
<select id="selected-model"><option selected="selected" value="302735">Stylemaster</option></select>
<input class="form-control" value="1886" min="1962" max="2026" type="number" data-val="true" data-val-required="The BeginYear field is required." id="BasicSearch_BeginYear" name="BasicSearch.BeginYear" />
<input class="form-control" value="2027" min="1962" max="2026" type="number" data-val="true" data-val-required="The EndYear field is required." id="BasicSearch_EndYear" name="BasicSearch.EndYear" />
<input name="__RequestVerificationToken" value="public-form-test-state"></form>
<table class="d-none d-sm-none d-md-table table table-bordered table-hover table-responsive-md bg-light">${header}<tbody>
<tr>
<td><button type="button" class="btn btn-primary" data-toggle="modal" data-target="#CHEVROLET14EKL64219">Pics</button></td>
<td>Richmond</td><td>CHEVROLET</td><td>Stylemaster</td><td>1947</td><td>BLACK</td><td>4 DOOR/SEDAN</td>
<td>
    3.5L
    6cyl
</td>
<td>GM 7 A</td><td>12/10/2026</td>
</tr>
</tbody></table>
<div class="modal fade" id="CHEVROLET14EKL64219" tabindex="-1" role="document" aria-labelledby="exampleModalLabel" aria-hidden="true">
<div class="modal-dialog" role="document"><div class="modal-content"><div class="modal-header">
<h5 class="modal-title" id="exampleModalLabel">Images for Stock# 000000087966</h5>
<button type="button" class="close" data-dismiss="modal" aria-label="Close"><span aria-hidden="true">&times;</span></button>
</div><div class="modal-body text-center"></div></div></div></div>
</body></html>`;

test("reads source fields and binds VIN, genuine stock and signed photo through the same dialog", () => {
  expect(parseChesterfieldInventory(page())).toEqual([
    {
      yard: "Fort Lee",
      make: "HONDA",
      model: "Accord",
      year: "1990",
      color: "GOLD",
      body: "Sedan",
      engine: "2.2L 4cyl",
      position: "Import 13 F",
      arrivalDate: "10/20/2026",
      vin: "1HGCB7669LA067658",
      stock: "000000085373",
      images: [
        "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/published-signed-id/image.jpg?keep=1&sig=2",
      ],
    },
  ]);
});

test("deduplicates the native first make option and retains exact query bounds", () => {
  const result = parseChesterfieldForm(searched(), {
    makeId: "298",
    modelId: "5017",
  });
  expect(result.makes).toEqual([
    { id: "298", label: "HONDA" },
    { id: "287", label: "FORD" },
  ]);
  expect(result.models).toHaveLength(2);
  expect(result.lower).toBe("1962");
  expect(result.upper).toBe("2026");
  expect(() =>
    parseChesterfieldForm(searched(), { makeId: "287", modelId: "5017" }),
  ).toThrow("different");
});

test("a search echoing the widened years returns a donor below the published minimum", () => {
  const form = parseChesterfieldForm(belowFormMinimumSearch, {
    makeId: "291",
    modelId: "302735",
  });
  expect([form.lower, form.upper]).toEqual(["1962", "2026"]);
  expect(parseChesterfieldInventory(belowFormMinimumSearch)).toEqual([
    {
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
    },
  ]);
});

test.each([
  // The server ignored the widened range and searched only the published bounds.
  belowFormMinimumSearch.replace('value="1886"', 'value="1962"'),
  belowFormMinimumSearch.replace('value="2027"', 'value="2026"'),
])("rejects a search response that narrowed the submitted years", (html) => {
  expect(() =>
    parseChesterfieldForm(html, { makeId: "291", modelId: "302735" }),
  ).toThrow("differ from the submitted search range 1886-2027");
});

// Live search 300/5144 captured 2026-12-11 and minimized (photo URLs
// replaced): one VIN at two yards renders two dialogs with one ID.
const crossYardRow = (yard: string, color: string, row: string, set: string) =>
  `<tr> <td><button type="button" class="btn btn-primary" data-toggle="modal" data-target="#DODGE2C4RDGCG6CR280515">Pics</button></td> <td>${yard}</td> <td>DODGE</td> <td>Grand Caravan</td> <td>2012</td> <td>${color}</td> <td>Minivan</td> <td> 3.6L 6cyl </td> <td>${row}</td> <td>${set}</td> </tr>`;
const crossYardModal = (stock: string, photo: string) =>
  `<!-- Modal --> <div class="modal fade" id="DODGE2C4RDGCG6CR280515" tabindex="-1" role="document" aria-labelledby="exampleModalLabel" aria-hidden="true"> <div class="modal-dialog" role="document"> <div class="modal-content"> <div class="modal-header"> <h5 class="modal-title" id="exampleModalLabel">Images for Stock# ${stock}</h5> <button type="button" class="close" data-dismiss="modal" aria-label="Close"> <span aria-hidden="true">&times;</span> </button> </div> <div class="modal-body text-center"> <img class="yard-veh-img mb-1" src="https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/${photo}/image.jpg" width="325" loading="lazy" /> </div> <div class="modal-footer"> <button type="button" class="btn btn-secondary" data-dismiss="modal">Close</button> </div> </div> </div> </div>`;
const crossYardRows =
  crossYardRow("Richmond", "SILVER", "Chrysler 1 F", "12/9/2026") +
  crossYardRow("Fort Lee", "GREY", "Chrysler 4 F", "11/27/2026");
const crossYardModals =
  crossYardModal("000000086908", "richmond-photo") +
  crossYardModal("000000087608", "fort-lee-photo");

test("binds each listing of a VIN shared across yards to its own dialog by native position", () => {
  const records = parseChesterfieldInventory(
    page(
      `<table>${header}<tbody>${crossYardRows}</tbody></table>${crossYardModals}`,
    ),
  );
  expect(
    records.map(({ yard, vin, stock, images }) => ({
      yard,
      vin,
      stock,
      images,
    })),
  ).toEqual([
    {
      yard: "Richmond",
      vin: "2C4RDGCG6CR280515",
      stock: "000000086908",
      images: [
        "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/richmond-photo/image.jpg",
      ],
    },
    {
      yard: "Fort Lee",
      vin: "2C4RDGCG6CR280515",
      stock: "000000087608",
      images: [
        "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/fort-lee-photo/image.jpg",
      ],
    },
  ]);
});

test.each([
  // One row for two dialogs: the second dialog has no listing.
  `<table>${header}<tbody>${crossYardRow("Richmond", "SILVER", "Chrysler 1 F", "12/9/2026")}</tbody></table>${crossYardModals}`,
  // Two rows share the dialog ID but not the VIN.
  `<table>${header}<tbody>${crossYardRows.replace("<td>DODGE</td>", "<td>RAM</td>")}</tbody></table>${crossYardModals}`,
])(
  "rejects a repeated dialog ID without one same-VIN row per dialog",
  (body) => {
    expect(() => parseChesterfieldInventory(page(body))).toThrow(
      "repeats donor dialog ID DODGE2C4RDGCG6CR280515",
    );
  },
);

test("missing photo dialogs never acquire invented VIN, stock or images", () => {
  const result = parseChesterfieldInventory(page(table));
  expect(result[0]?.stock).toBe("");
  expect(result[0]?.images).toEqual([]);
  // The native target still supplies the source VIN, even when its dialog is absent.
  expect(result[0]?.vin).toBe("1HGCB7669LA067658");
  const missing = parseChesterfieldInventory(
    page(table.replace(/<button[^>]*>Pics<\/button>/, "")),
  );
  expect(missing[0]?.vin).toBe("");
});

test("accepts an explicit native empty result only with the full result structure", () => {
  const emptyTable = `<table>${header}<tbody></tbody></table>`;
  expect(() => parseChesterfieldInventory(page(emptyTable))).toThrow(
    "no-matches",
  );
  expect(
    parseChesterfieldInventory(
      page(
        emptyTable +
          "<h2>Sorry, there aren&#x27;t any matches in our current yard vehicle inventory.</h2>",
      ),
    ),
  ).toEqual([]);
  expect(() =>
    parseChesterfieldInventory(
      page("there aren't any matches in our current yard vehicle inventory"),
    ),
  ).toThrow("tables");
});

test.each([
  page().replace("</html>", ""),
  page().replace("<th>Color</th>", "<th>Paint</th>"),
  page().replace("<td>GOLD</td>", ""),
  page().replace("</tr></tbody>", "</tbody>"),
  page().replace("</tbody>", ""),
  page().replace("</tbody>", "<td>orphan donor cell</td></tbody>"),
  page().replace("</div></div></div></div>", ""),
  page().replace("</body>", '<a rel="next" href="?page=2">Next</a></body>'),
  page().replace("</body>", '<nav class="pagination">Next</nav></body>'),
  page(table + modal + modal),
  page(`<table>${header}<tbody>${row.repeat(500)}</tbody></table>${modal}`),
])("rejects partial, changed, ambiguous and capped native results", (html) => {
  expect(() => parseChesterfieldInventory(html)).toThrow();
});

test.each([
  page().replace('value="1962"', 'value="2000"'),
  page().replace('name="__RequestVerificationToken"', 'name="other"'),
  page().replace(
    '<option value="298">HONDA</option>',
    '<option value="298">OTHER</option>',
  ),
  page().replace('method="post"', 'method="get"'),
  page().replace('value="5018"', 'selected value="5018"'),
])("rejects narrowed or contradictory form controls", (html) => {
  expect(() => parseChesterfieldForm(html)).toThrow();
});
