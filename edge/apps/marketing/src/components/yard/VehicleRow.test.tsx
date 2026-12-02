import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { VehicleRow } from "./VehicleRow.tsx";

const vehicle = {
  vin: "1G1105S38JU149204",
  year: 2018,
  title: "2018 Chevrolet Impala",
  make: "Chevrolet",
  model: "Impala",
  sourceModel: null,
  trim: null,
  engine: null,
  color: null,
  stockNumber: null,
  section: null,
  row: null,
  space: null,
  imageUrl: "https://example.invalid/photo.jpg",
  addedAt: 0,
  addedBy: "first-seen" as const,
  detailsUrl: "https://ario.autorecycler.io/search?yard=yard%2Fnorth&inv=A%2BB%20%26%2FC",
};

test.each(["columns", "stacked"] as const)(
  "both %s row links open the archived vehicle",
  (layout) => {
    const html = renderToStaticMarkup(
      <VehicleRow
        vehicle={vehicle}
        source="autorecycler"
        badgesUntil={null}
        stale={null}
        layout={layout}
      />,
    );

    expect(
      html.split('href="https://ario.autorecycler.io/yard/yard%2Fnorth?inventory=A%2BB%20%26%2FC"')
        .length - 1,
    ).toBe(2);
    expect(html).toContain("Yard listing");
    expect(html).not.toContain("/search?yard=");
  },
);

test("manual-search yards still omit both listing links", () => {
  const html = renderToStaticMarkup(
    <VehicleRow vehicle={vehicle} source="budget" badgesUntil={null} stale={null} />,
  );

  expect(html).not.toContain("Yard listing");
  expect(html).not.toContain("ario.autorecycler.io");
});
