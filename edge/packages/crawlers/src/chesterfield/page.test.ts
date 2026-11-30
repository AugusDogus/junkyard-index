import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readChesterfieldQuery } from "./page.ts";

const query = { makeId: "298", modelId: "5017" };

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
]
  .map((value) => "<th>" + value + "</th>")
  .join("");

const form = `<form id="basic-search-form" method="POST"><select id="selected-make"><option selected value="298">HONDA</option></select>
<select id="selected-model"><option selected value="5017">Accord</option></select>
<input name="BasicSearch.BeginYear" min="1962" max="2026" value="1962"><input name="BasicSearch.EndYear" min="1962" max="2026" value="2026">
<input name="__RequestVerificationToken" value="fixture"></form>`;

const empty =
  "<html>" +
  form +
  "<table><thead><tr>" +
  headings +
  "</tr></thead><tbody></tbody></table><h2>there aren't any matches in our current yard vehicle inventory</h2></html>";

test("accepts only the requested complete native make/model and explicit empty table", async () => {
  expect(await Effect.runPromise(readChesterfieldQuery(query, empty))).toEqual([]);

  for (const body of [
    empty.replace("5017", "9001"),
    empty.replace("<h2>", "<div>"),
    empty.replace("</html>", ""),
    empty.replace("<table>", '<a rel="next"></a><table>'),
  ]) {
    expect(
      (await Effect.runPromise(readChesterfieldQuery(query, body).pipe(Effect.result)))._tag,
    ).toBe("Failure");
  }
});
