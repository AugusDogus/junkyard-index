import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HiddenSources } from "~/lib/hidden-source";
import type { YardVehicle } from "~/lib/yard-inventory";
import { VehicleRow } from "./VehicleRow";

const vehicle: YardVehicle = {
  vin: "1234567890123456789012345",
  year: 2004,
  make: "Honda",
  model: "Civic",
  trim: null,
  engine: null,
  color: null,
  stockNumber: "123",
  section: null,
  row: null,
  space: null,
  addedAt: Date.parse("2026-11-17"),
  addedBy: "yard",
  imageUrl: null,
  detailsUrl: null,
};

test("vehicles without photos use text-only rows and omit missing row notices", () => {
  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={vehicle}
      source="allied"
      publishedAt={null}
      lastChecked={null}
      layout="columns"
      hiddenSources={HiddenSources.none}
    />,
  );
  expect(html).toContain(vehicle.vin);
  expect(html).toContain("In the yard since");
  expect(html).not.toContain("No photo");
  expect(html).not.toContain("aspect-[4/3]");
  expect(html).not.toContain("Row not listed");
});

test("photos and actual yard positions remain visible", () => {
  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={{
        ...vehicle,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/kk25/car.jpg",
        row: "12",
      }}
      source="allied"
      publishedAt={null}
      lastChecked={null}
      layout="stacked"
      hiddenSources={HiddenSources.none}
    />,
  );
  expect(html).toContain(
    'src="https://da8h1v3w8q6n5.cloudfront.net/kk25/car.jpg"',
  );
  expect(html).toContain("Row 12");
});

test("the photo links to the yard listing without a second accessible link", () => {
  const href = "https://inventory-row.test/listing/123";
  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={{
        ...vehicle,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/kk25/car.jpg",
        detailsUrl: href,
      }}
      source="allied"
      publishedAt={null}
      lastChecked={null}
      layout="columns"
      hiddenSources={HiddenSources.none}
    />,
  );
  const links = [...html.matchAll(/<a [^>]*>/g)].map(([tag]) => tag);
  expect(links).toHaveLength(2);
  const [photo, listing] = links;
  expect(photo).toContain(`href="${href}"`);
  expect(photo).toContain('aria-hidden="true"');
  expect(photo).toContain('tabindex="-1"');
  expect(photo).toContain('target="_blank"');
  expect(listing).toContain(`href="${href}"`);
  expect(listing).not.toContain("aria-hidden");
});

test("photos of vehicles without a yard listing stay plain", () => {
  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={{
        ...vehicle,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/kk25/car.jpg",
      }}
      source="allied"
      publishedAt={null}
      lastChecked={null}
      layout="columns"
      hiddenSources={HiddenSources.none}
    />,
  );
  expect(html).toContain("aspect-[4/3]");
  expect(html).not.toContain("<a ");
});
