import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readNvpapCensus, type NvpapRequest } from "./census.ts";
import { NVPAP_YARDS, type NvpapYardCode } from "./yard.ts";
import { parseNvpapPage } from "./page.ts";

test("Nevada rejects a missing contact directory before requesting stock", async () => {
  const calls: string[] = [];

  const result = await Effect.runPromise(
    Effect.result(
      readNvpapCensus((request) =>
        Effect.sync(() => {
          calls.push(request.target);

          return new TextEncoder().encode("<html></html>");
        }),
      ),
    ),
  );

  expect(result._tag).toBe("Failure");
  expect(calls).toEqual(["https://nvpap.com/contact.html"]);
});

const encode = (text: string) => new TextEncoder().encode(text);

const contact = encode(
  '<html><script type="application/ld+json">' +
    JSON.stringify({
      department: NVPAP_YARDS.map((y) => ({
        telephone: y.phone,
        address: {
          streetAddress: y.address,
          addressLocality: y.city,
          addressRegion: "NV",
          postalCode: y.postalCode,
          addressCountry: "US",
        },
      })),
    }) +
    "</script></html>",
);

function stockPage(yard: NvpapYardCode, count: number, buttonYear = 2000) {
  const vin = yard === "1074" ? "1HGCM82633A004352" : "1M8GDM9AXKP042788";
  const store = yard === "1074" ? "Las Vegas" : "Henderson";

  const metadata = Array.from({ length: count }, () => [
    "Ford",
    "Focus",
    2000,
    vin,
    0,
    Number(yard),
  ]);

  const rows = metadata.map((_, i) => {
    const stock = (yard === "1074" ? "L" : "H") + String(i).padStart(6, "0");

    const cells = Object.entries({ stock, store, year: String(buttonYear), model: "Ford Focus" })
      .map(([k, v]) => '<div class="products-body-search__' + k + '">' + v + "</div>")
      .join("");

    return (
      '<div class="products-body-search__item" id="pt1-row-' +
      i +
      '">' +
      cells +
      '<button data-pt1-vin="' +
      vin +
      '"></button></div>'
    );
  });

  const contents = count
    ? '<div class="products-body-search">' + rows.join("") + "</div>"
    : '<div class="body-search-results__empty"></div>';

  const html = '<div class="body-search-results">' + contents + "</div>";

  return (
    String(html.length).padStart(6, "0") +
    "\n" +
    html +
    JSON.stringify({ search_results: metadata })
  );
}

function census(stock: (yard: NvpapYardCode, year: number) => string) {
  const requests: NvpapRequest[] = [];

  const run = readNvpapCensus((request) =>
    Effect.sync(() => {
      requests.push(request);

      if (request.method === "GET") return contact;
      const year = Number(new URLSearchParams(request.body).get("years"));

      return encode(stock(request.yard, year));
    }),
  );

  return { requests, run };
}

test("both yards recover their broad donors and keep nullable vehicle fields", async () => {
  const { requests, run } = census((yard, year) =>
    stockPage(yard, Number(year === 0 || year === 2000)),
  );

  const result = await Effect.runPromise(run);
  expect(result.pages).toBe(432);
  expect(requests.filter((r) => r.method === "GET")).toHaveLength(27);
  expect(result.vehicles.map((v) => [v.locationCode, v.model, v.color, v.row])).toEqual([
    ["1074", "Focus", null, null],
    ["1075", "Focus", null, null],
  ]);
  expect(result.yards.map((y) => y.emitted)).toEqual([1, 1]);
});

test("a missing broad donor or a saturated year cannot close the first yard", async () => {
  for (const count of [0, 200]) {
    const { requests, run } = census((yard, year) =>
      stockPage(yard, year === 0 ? 1 : Number(year === 2000) * count),
    );

    expect((await Effect.runPromise(Effect.result(run)))._tag).toBe("Failure");
    expect(requests.some((request) => request.method === "POST" && request.yard === "1075")).toBe(
      false,
    );
  }
});

test("a contradictory year cell retains a bound VIN while a foreign store rejects the page", () => {
  const page = parseNvpapPage(stockPage("1074", 1, 2001), "1074", 2000);
  expect(page.records).toHaveLength(0);
  expect(page.contradictions.map((c) => c.vin)).toEqual(["1HGCM82633A004352"]);
  expect(() => parseNvpapPage(stockPage("1075", 1), "1074", 2000)).toThrow();
});
