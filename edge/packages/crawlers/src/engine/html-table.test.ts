import { describe, expect, test } from "bun:test";
import { readHtmlTable, readHtmlText, readSelectOptions } from "./html-table.ts";

describe("Engine tolerant HTML table reader (htmlparser2)", () => {
  test("handles broken <th>REF</> tag, thead, and reordered columns mapped by header alias", () => {
    const html = [
      "<!doctype html><html><body>",
      "<table>",
      "<thead><tr><th>YEAR</th><th>MAKE</th><th>MODEL</th><th>REF</>\r\n                    <th>COLOR</th><th>ROW</th><th>ARRIVAL DATE</th><th>IMAGE</th></tr></thead>",
      '<tr><td>2015</td><td>FORD</td><td>ESCAPE</td><td>2.5L</td><td>BLK</td><td>3</td><td>12/19/2026</td><td><a href="/PickersLongviewPhotos/STK020001.jpg"><img src="/PickersLongviewPhotos/STK020001.jpg"></a></td></tr>',
      "</table>",
      "</body></html>",
    ].join("");

    const result = readHtmlTable(html, {
      requiredHeaders: [
        "year",
        "make",
        "model",
        "color",
        ["reference", "ref"],
        "row",
        "arrival date",
        ["image", "photo"],
      ],
    });

    expect(result).not.toBeNull();
    expect(result?.complete).toBe(true);
    expect(result?.headers).toEqual([
      "year",
      "make",
      "model",
      "ref",
      "color",
      "row",
      "arrival date",
      "image",
    ]);
    expect(result?.rows).toHaveLength(1);

    const row = result?.rows[0];
    expect(row?.year?.text).toBe("2015");
    expect(row?.make?.text).toBe("FORD");
    expect(row?.model?.text).toBe("ESCAPE");
    expect(row?.reference?.text).toBe("2.5L");
    expect(row?.color?.text).toBe("BLK");
    expect(row?.row?.text).toBe("3");
    expect(row?.["arrival date"]?.text).toBe("12/19/2026");
    expect(row?.image?.hrefs).toEqual(["/PickersLongviewPhotos/STK020001.jpg"]);
    expect(row?.image?.srcs).toEqual(["/PickersLongviewPhotos/STK020001.jpg"]);
  });

  test("decodes HTML named and numeric entities natively without regex", () => {
    const html = [
      "<table>",
      "<tr><th>Make &amp; Model</th><th>Notes</th></tr>",
      "<tr><td>J&amp;V &quot;Import&quot;&nbsp;&#39;A&#39;</td><td>5.3L&nbsp;&amp;&nbsp;V8</td></tr>",
      "</table>",
    ].join("");

    const result = readHtmlTable(html, {
      requiredHeaders: ["make & model", "notes"],
    });

    expect(result?.complete).toBe(true);
    expect(result?.rows[0]?.["make & model"]?.text).toBe("J&V \"Import\" 'A'");
    expect(result?.rows[0]?.notes?.text).toBe("5.3L & V8");
  });

  test("preserves escaped &lt;/&gt; text while ignoring bogus </> empty end tags", () => {
    const html = "<table><tr><th>Tag</th></tr><tr><td>&lt;/&gt;</td></tr></table>";
    const result = readHtmlTable(html, { requiredHeaders: ["tag"] });

    expect(result?.complete).toBe(true);
    expect(result?.rows[0]?.tag?.text).toBe("</>");
  });

  test("reports complete: false when table is truncated halfway without closing </table>", () => {
    const truncated = [
      "<!doctype html><html><body>",
      "<table>",
      "<tr><th>YEAR</th><th>MAKE</th><th>MODEL</th></tr>",
      "<tr><td>2015</td><td>FORD</td><td>F-150</td></tr>",
      "<tr><td>2016</td><td>HON",
    ].join("");

    const result = readHtmlTable(truncated, {
      requiredHeaders: ["year", "make", "model"],
    });

    expect(result).not.toBeNull();
    expect(result?.complete).toBe(false);
    expect(result?.rows).toHaveLength(1);
    expect(result?.malformedRows).toHaveLength(1);
  });

  test("returns null when no table matches the required headers", () => {
    const html =
      "<table><tr><th>Hours</th><th>Phone</th></tr><tr><td>8-5</td><td>555-0100</td></tr></table>";

    const result = readHtmlTable(html, { requiredHeaders: ["year", "make", "model"] });

    expect(result).toBeNull();
  });

  test("skips script and style contents inside cells and document text", () => {
    const html = [
      "<html><head><style>body { color: red; }</style></head><body>",
      "<script>const phone = '999-999-9999';</script>",
      "<p>Call 870-772-1880 today</p>",
      "<table><tr><th>Year</th><th>Make</th></tr><tr><td><script>x=1</script>2014</td><td>HONDA</td></tr></table>",
      "</body></html>",
    ].join("");

    expect(readHtmlText(html)).toBe("Call 870-772-1880 today Year Make 2014 HONDA");

    const table = readHtmlTable(html, { requiredHeaders: ["year", "make"] });
    expect(table?.rows[0]?.year?.text).toBe("2014");
  });

  test("readSelectOptions extracts unique non-empty option values and requires explicit </select>", () => {
    const html = [
      '<form><select name="VehicleMake">',
      '<option value="">Any Make</option>',
      '<option value="FORD">Ford</option>',
      '<option value="HONDA">Honda</option>',
      '<option value="FORD">Ford Duplicate</option>',
      "</select></form>",
    ].join("");

    expect(readSelectOptions(html, "vehiclemake")).toEqual({
      complete: true,
      options: ["FORD", "HONDA"],
    });
    expect(readSelectOptions("<form></form>", "vehiclemake")).toBeNull();
  });

  test("readSelectOptions reports complete: false on a cut-off <select> page", () => {
    const truncated = [
      '<!doctype html><html><body><form><select name="VehicleMake">',
      '<option value="">Select Make</option>',
      '<option value="ACURA">ACURA</option>',
      '<option value="FORD">FO',
    ].join("");

    const result = readSelectOptions(truncated, "VehicleMake");
    expect(result).toEqual({
      complete: false,
      options: ["ACURA", "FORD"],
    });
  });

  test("treats a lone full-width colspan notice row as emptyNotice with zero malformed rows", () => {
    const html = [
      "<table>",
      "<thead><tr><th>YEAR</th><th>MAKE</th><th>MODEL</th><th>ROW</th></tr></thead>",
      '<tbody><tr><td colspan="4">No results found</td></tr></tbody>',
      "</table>",
    ].join("");

    const result = readHtmlTable(html, { requiredHeaders: ["year", "make", "model", "row"] });
    expect(result?.complete).toBe(true);
    expect(result?.rows).toEqual([]);
    expect(result?.malformedRows).toEqual([]);
    expect(result?.emptyNotice).toBe("No results found");
  });

  test("isolates missing-cell and mid-row colspan rows into malformedRows without shifting columns", () => {
    const html = [
      "<table>",
      "<tr><th>YEAR</th><th>MAKE</th><th>MODEL</th><th>ROW</th></tr>",
      "<tr><td>2015</td><td>FORD</td><td>ESCAPE</td><td>12</td></tr>",
      "<tr><td>2016</td><td>HONDA</td><td>14</td></tr>",
      '<tr><td colspan="2">2017 CHEVY</td><td>MALIBU</td><td>9</td></tr>',
      "<tr><td>2018</td><td>TOYOTA</td><td>CAMRY</td><td>7</td></tr>",
      "</table>",
    ].join("");

    const result = readHtmlTable(html, { requiredHeaders: ["year", "make", "model", "row"] });
    expect(result?.complete).toBe(true);
    expect(result?.emptyNotice).toBeNull();
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows[0]?.model?.text).toBe("ESCAPE");
    expect(result?.rows[1]?.model?.text).toBe("CAMRY");
    expect(result?.malformedRows).toHaveLength(2);
    expect(result?.malformedRows[0]?.expectedColumns).toBe(4);
    expect(result?.malformedRows[0]?.cells).toHaveLength(3);
    expect(result?.malformedRows[0]?.isFullWidthNotice).toBe(false);
    expect(result?.malformedRows[1]?.cells[0]?.colspan).toBe(2);
    expect(result?.malformedRows[1]?.isFullWidthNotice).toBe(false);
  });

  test("enforces optional id and requireUnique matching", () => {
    const html = [
      '<table id="recent"><tr><th>YEAR</th><th>MAKE</th></tr><tr><td>2020</td><td>FORD</td></tr></table>',
      '<table id="vehicles"><tr><th>YEAR</th><th>MAKE</th></tr><tr><td>2015</td><td>HONDA</td></tr></table>',
    ].join("");

    const targeted = readHtmlTable(html, {
      requiredHeaders: ["year", "make"],
      id: "vehicles",
      requireUnique: true,
    });

    expect(targeted?.rows[0]?.make?.text).toBe("HONDA");
    expect(
      readHtmlTable(html, {
        requiredHeaders: ["year", "make"],
        requireUnique: true,
      }),
    ).toBeNull();
    expect(
      readHtmlTable(`${html}<table id="vehicles"><tr><th>Other</th></tr></table>`, {
        requiredHeaders: ["year", "make"],
        id: "vehicles",
        requireUnique: true,
      }),
    ).toBeNull();
  });
});
