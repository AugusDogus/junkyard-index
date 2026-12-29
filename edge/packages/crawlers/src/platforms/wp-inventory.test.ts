import { describe, expect, test } from "bun:test";
import { parseWpInventoryPagination, parseWpInventoryTable } from "./wp-inventory.ts";

describe("wp-inventory platform helpers", () => {
  test("parses wpinventory_loop_all_table with omitted </td> tags and cell anchors", () => {
    const html = [
      '<table class="wpinventory_loop wpinventory_loop_all wpinventory_loop_all_table">',
      '<thead><tr><th class="inventory_year">Year</th><th class="inventory_serial">VIN</th></tr></thead>',
      "<tbody>",
      '<tr class="wpinventory_item wpinventoryitem-55">',
      '<td class="inventory_year"><a href="https://yard.test/vehicle-search/?inventory_id=55">2015</a>',
      '<td class="inventory_serial"><a href="https://yard.test/vehicle-search/?inventory_id=55">1HGCM82633A100001</a>',
      "</tr>",
      "</tbody></table>",
    ].join("");

    const rows = parseWpInventoryTable(html, {
      label: "Demo",
      columns: [
        { className: "inventory_year", headerText: "Year", requireHeaderClass: true },
        { className: "inventory_serial", headerText: "VIN", requireHeaderClass: true },
      ],
      requireLoopAllClasses: true,
      itemUrlOrigin: "https://yard.test",
      itemUrlPath: "/vehicle-search/",
      requireCellAnchorUrl: true,
    });

    expect(rows.length).toBe(1);
    expect(rows[0]?.itemId).toBe("55");
    expect(rows[0]?.cells).toEqual(["2015", "1HGCM82633A100001"]);
    expect(rows[0]?.itemUrl).toBe("https://yard.test/vehicle-search/?inventory_id=55");
  });

  test("validates wpinventory_pagination range and contiguous links, failing closed on drift", () => {
    const html = [
      '<div class="wpinventory_pagination">',
      '<span class="wpinventory_showing">Showing 1 - 2 of 3 items</span>',
      '<a class="page page_current" href="https://yard.test/inv?inventory_page=0">1</a>',
      '<a class="page" href="https://yard.test/inv?inventory_page=1">2</a>',
      '<a class="page" href="https://yard.test/inv?inventory_page=1">&gt;</a>',
      "</div>",
    ].join("");

    const res = parseWpInventoryPagination(html, {
      label: "Demo",
      origin: "https://yard.test",
      index: 0,
      pageSize: 2,
      maxPages: 10,
      rowCount: 2,
      expectedHrefForPage: (i) => `https://yard.test/inv?inventory_page=${i}`,
    });

    expect(res).toEqual({ total: 3, pages: 2 });

    expect(() =>
      parseWpInventoryPagination(html, {
        label: "Demo",
        origin: "https://yard.test",
        index: 0,
        pageSize: 2,
        maxPages: 10,
        rowCount: 1,
        expectedHrefForPage: (i) => `https://yard.test/inv?inventory_page=${i}`,
      }),
    ).toThrow(/do not reconcile/u);
  });
});
