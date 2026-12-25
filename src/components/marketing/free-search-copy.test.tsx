import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AdvancedFiltersUpsell } from "../search/FilterFields";

test("filter upsell distinguishes free years and radius from Lite filters", () => {
  const html = renderToStaticMarkup(<AdvancedFiltersUpsell />);
  expect(html).toContain("Year range and distance radius are free");
  expect(html).not.toContain("make, year");
});
