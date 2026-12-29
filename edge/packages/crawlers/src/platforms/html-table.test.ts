import { describe, expect, test } from "bun:test";
import {
  STANDARD_VEHICLES_DATATABLE_INIT,
  acceptYardVehicle,
  assertCompleteHtml,
  assertSingleCanonicalLink,
  assertSingleVehiclesDataTable,
  decodeLenientHtmlText,
  decodeStrictHtmlText,
  extractBalancedElements,
  extractStrictElements,
  extractTableSections,
  hasHtmlContinuationControls,
  isUsableText,
  yardDefinition,
  optionalCleanText,
  parseIsoDateMidnight,
  parseSucuriChallengeCookie,
  parseUsDotDate,
  parseUsSlashDate,
  readTagAttribute,
  resolveTableRows,
  stripHtmlRawText,
} from "./html-table.ts";

describe("platforms/html-table helpers", () => {
  test("stripHtmlRawText and assertCompleteHtml fail closed on truncation and unclosed raw elements", () => {
    expect(assertCompleteHtml("<html><body><p>ok</p></body></html>", "Demo")).toContain(
      "<p>ok</p>",
    );
    expect(() => stripHtmlRawText("<html><!-- unclosed")).toThrow(/Unclosed/);
    expect(() => stripHtmlRawText("<html><script>alert(1)")).toThrow(/Unclosed/);
    expect(() => assertCompleteHtml("<html><body>truncated", "Demo")).toThrow(/truncated/);
    expect(() =>
      assertCompleteHtml("<html><body>ok</html>", "Demo", { requireBodyClose: true }),
    ).toThrow(/truncated/);
    expect(() =>
      assertCompleteHtml("<html><body>1</body><body>2</body></html>", "Demo", {
        requireUniqueRoot: true,
      }),
    ).toThrow(/duplicate root/);
  });

  test("assertSingleVehiclesDataTable verifies exact inline initializer and rejects ajax or missing scripts", () => {
    const valid = `<html><head><script> ${STANDARD_VEHICLES_DATATABLE_INIT} </script></head></html>`;
    expect(() =>
      assertSingleVehiclesDataTable(
        valid,
        { kind: "exact", value: STANDARD_VEHICLES_DATATABLE_INIT },
        "Demo",
      ),
    ).not.toThrow();

    const ajaxChanged =
      '<html><script>$(document).ready(function(){$("#vehicles").dataTable({serverSide:true});});</script></html>';

    expect(() =>
      assertSingleVehiclesDataTable(
        ajaxChanged,
        { kind: "exact", value: STANDARD_VEHICLES_DATATABLE_INIT },
        "Demo",
      ),
    ).toThrow(/DataTable initialization changed/);
  });

  test("readTagAttribute rejects duplicate attributes and decodes values cleanly", () => {
    expect(readTagAttribute('<td data-label="VIN" class="v">', "data-label")).toBe("VIN");
    expect(() => readTagAttribute('<td data-label="A" data-label="B">', "data-label")).toThrow(
      /Duplicate/,
    );
  });

  test("extractBalancedElements, extractStrictElements, and extractTableSections enforce structure", () => {
    const html = '<div id="a"><span>1</span><div>inner</div></div>';
    const divs = extractBalancedElements(html, "div", (tag) => readTagAttribute(tag, "id") === "a");
    expect(divs).toHaveLength(1);
    expect(divs[0]?.body).toBe("<span>1</span><div>inner</div>");

    expect(() => extractBalancedElements("<div><span>unclosed", "div")).toThrow(/Unclosed/);
    expect(() => extractStrictElements("<td><td>nested</td></td>", "td")).toThrow(/Malformed/);

    const tableInner = "<thead><tr><th>Year</th></tr></thead><tbody><tr><td>2020</td></tr></tbody>";
    const sections = extractTableSections(tableInner);
    expect(sections.head).toContain("Year");
    expect(sections.body).toContain("2020");

    expect(() => extractTableSections("<table></table><thead></thead><tbody></tbody>")).toThrow(
      /Nested/,
    );
    expect(() => extractTableSections("<thead></thead><tbody></tbody><td>stray</td>")).toThrow(
      /outside/,
    );
  });

  test("decodeStrictHtmlText and decodeLenientHtmlText decode entities and fail closed when strict", () => {
    expect(decodeStrictHtmlText("<b>Ford &amp; Sons&#39;</b>")).toBe("Ford & Sons'");
    expect(() => decodeStrictHtmlText("bad &bogus;")).toThrow(/Unsupported HTML entity/);
    expect(decodeStrictHtmlText("bad &bogus;", { optional: true })).toBe("");
    expect(
      decodeStrictHtmlText("Line 1<br>Line 2 &ndash; ok", {
        brToSpace: true,
        extraEntities: new Map([["ndash", "\u2013"]]),
      }),
    ).toBe("Line 1 Line 2 \u2013 ok");
    expect(decodeLenientHtmlText("<span>&#x27;A&nbsp;&amp;&nbsp;B&#39;</span>")).toBe("'A & B'");
  });

  test("assertSingleCanonicalLink and hasHtmlContinuationControls detect drift and pagination", () => {
    const html =
      '<link rel="canonical" href="https://example.test/inventory/"><a href="/about">About</a>';

    expect(() =>
      assertSingleCanonicalLink(html, "https://example.test/inventory/", "Demo"),
    ).not.toThrow();
    expect(() => assertSingleCanonicalLink(html, "https://example.test/other/", "Demo")).toThrow(
      /canonical/,
    );

    expect(
      hasHtmlContinuationControls(html, {
        baseUrl: "https://example.test/inventory/",
        origin: "https://example.test",
        inventoryPathRe: /^\/inventory(?:\/|$)/u,
        checkPaginationClasses: true,
      }),
    ).toBe(false);

    expect(
      hasHtmlContinuationControls('<a href="/inventory/?page=2">Next</a>', {
        baseUrl: "https://example.test/inventory/",
        origin: "https://example.test",
        inventoryPathRe: /^\/inventory(?:\/|$)/u,
      }),
    ).toBe(true);

    expect(
      hasHtmlContinuationControls(
        '<div class="pagination"><a rel="next" href="/p/2">Next</a></div>',
        {
          checkButtonsAndLinks: true,
        },
      ),
    ).toBe(true);
  });

  test("date parsers validate strict calendar boundaries", () => {
    expect(parseUsSlashDate("12/23/26", { requireTwoDigitYear: true })).toBe("2026-12-23");
    expect(
      parseUsSlashDate("12/23/26", { requireTwoDigitYear: true, format: "iso-midnight" }),
    ).toBe("2026-12-23T00:00:00.000Z");
    expect(parseUsSlashDate("02/30/26", { requireTwoDigitYear: true })).toBeNull();
    expect(parseUsSlashDate("5/8/99", { allowSingleDigit: true, twoDigitCutoff: 70 })).toBe(
      "1999-05-08",
    );
    expect(parseUsSlashDate("12/25/2026", { requireFourDigitYear: true })).toBe("2026-12-25");
    expect(parseUsDotDate("12.23.26")).toBe("2026-12-23");
    expect(parseUsDotDate("02.30.26")).toBeNull();
    expect(parseIsoDateMidnight("2026-12-18")).toBe("2026-12-18T00:00:00.000Z");
    expect(parseIsoDateMidnight("2026-02-29")).toBeNull();
  });

  test("parseSucuriChallengeCookie decodes static Sucuri challenge without eval and rejects tampered payloads", () => {
    const inner =
      "a='0123456789abcdef' + '0123456789abcdef';document.cookie='sucuri_cloudproxy_uuid_123456789' + String.fromCharCode(61) + a + ';path=/;max-age=86400;SameSite=Lax;Secure'; location.reload();";

    const html = `<html><script>S='${btoa(inner)}';</script></html>`;
    expect(parseSucuriChallengeCookie(html)).toBe(
      "sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    );

    const malicious = `<html><script>S='${btoa("a=fetch('https://evil');document.cookie='x' + a + ';path=/;max-age=86400;SameSite=Lax;Secure'; location.reload();")}';</script></html>`;
    expect(() => parseSucuriChallengeCookie(malicious)).toThrow(/unsupported term/);
  });

  test("resolveTableRows rejects conflicting VINs/stocks and preserves ordering", () => {
    const rows = [
      {
        vin: "1HGCM82633A100001",
        year: "2010",
        make: "Honda",
        model: "Accord",
        stock: "S1",
        date: "2026-12-01",
      },
      {
        vin: "1HGCM82633A100001",
        year: "2010",
        make: "Honda",
        model: "Accord",
        stock: "S1",
        date: "2026-12-20",
      },
      {
        vin: "1HGCM82633A100002",
        year: "2011",
        make: "Ford",
        model: "Focus",
        stock: "S2",
        date: "2026-12-10",
      },
      {
        vin: "1HGCM82633A100002",
        year: "2012",
        make: "Ford",
        model: "Fusion",
        stock: "S3",
        date: "2026-12-11",
      },
    ];

    const out = resolveTableRows({
      yardCode: "test",
      rows,
      extractVin: (r) => r.vin,
      claimKey: (r) => JSON.stringify([r.year, r.make, r.model]),
      sort: (a, b) => b.date.localeCompare(a.date),
    });

    expect(out.rejected).toHaveLength(2);
    expect(out.cars).toHaveLength(2);
    expect(out.cars[0]?.row.date).toBe("2026-12-20");
  });

  test("text filters, makeYard, and acceptYardVehicle construct clean values", () => {
    expect(isUsableText("Blue")).toBe(true);
    expect(isUsableText("Unknown")).toBe(false);
    expect(optionalCleanText("N/A")).toBeNull();
    expect(optionalCleanText("***", { rejectStars: true })).toBeNull();
    expect(optionalCleanText("Row 4")).toBe("Row 4");

    const yard = yardDefinition({
      source: "aero",
      code: "shreveport",
      name: "Aero Auto Parts",
      operator: "Aero Auto Parts LLC",
      address: "707 Aero Drive",
      city: "Shreveport",
      state: "LA",
      stateName: "Louisiana",
      postalCode: "71107",
      lat: 32.528713,
      lng: -93.7699419,
      websiteUrl: "https://aeroautosalvage.com/vehicle-inventory/",
      phone: "318-227-1010",
      email: null,
      initialMinimumCount: 43,
    });

    expect(yard.service.kind).toBe("both");

    const res = acceptYardVehicle(
      yard,
      { lat: 32.5, lng: -93.7 },
      {
        source: "aero",
        vin: "1HGCM82633A100001",
        year: 2010,
        make: "Honda",
        model: "Accord",
      },
    );

    expect(res._tag).toBe("Accepted");
  });
});
