import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { HomepageYard } from "~/lib/homepage-inventory";
import { getYardDetails } from "~/lib/yard-details";
import { YardDirectory } from "./YardDirectory";
import { MapYard } from "./yard-map-data";
import { homeMetadata } from "./home-metadata";

const yards: MapYard[] = Array.from({ length: 382 }, (_, index) => ({
  source: "pyp",
  code: String(index),
  name: `Yard ${index}`,
  city: "City",
  state: "CA",
  lat: 34,
  lng: -118,
  vehicleCount: 100,
  address: "123 Main St",
  phone: "555-123-4567",
  email: "yard@example.com",
  path: { href: `/junkyards/california/yard-${index}` },
  website: { href: "https://example.com", kind: "yard" },
}));

test("directory renders a bounded window with crawlable inventory links", () => {
  const html = renderToStaticMarkup(
    <YardDirectory yards={yards} selected={null} onSelect={() => {}} />,
  );
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  expect(buttons.length).toBeGreaterThan(0);
  expect(buttons.length).toBeLessThan(15);
  expect(html).toContain('href="/junkyards/california/yard-0"');
  expect(html).toContain('aria-setsize="382"');
  expect(html).toContain('aria-posinset="1"');
  expect(
    buttons.filter((button) => button.includes('tabindex="0"')),
  ).toHaveLength(1);
  const links = html.match(/<a[^>]*>/g) ?? [];
  // Only the active yard's inventory, website, two directions, phone, and email join Tab order.
  expect(links.filter((link) => link.includes('tabindex="0"'))).toHaveLength(6);
  expect(
    links.filter((link) => link.includes('tabindex="-1"')).length,
  ).toBeGreaterThan(0);
});

test("each yard links to Google Maps directions and to Apple Maps", () => {
  const html = renderToStaticMarkup(
    <YardDirectory yards={yards} selected={null} onSelect={() => {}} />,
  );
  expect(html).toContain(
    'href="https://www.google.com/maps/dir/?api=1&amp;destination=Yard+0%2C+123+Main+St%2C+City%2C+CA"',
  );
  expect(html).toContain('aria-label="Directions to Yard 0 in City, CA');
  expect(html).toContain(
    'href="https://maps.apple.com/?daddr=123+Main+St%2C+City%2C+CA&amp;q=Yard+0"',
  );
  expect(html).toContain(
    'aria-label="Apple Maps directions to Yard 0 in City, CA',
  );
  expect(html).not.toContain("on Google Maps");
});

test("the map payload leaves out what the browser can derive", () => {
  const inventory = {
    source: "pyp",
    code: "1",
    name: "Yard",
    city: "City",
    state: "CA",
    lat: 34,
    lng: -118,
  };
  const yard: HomepageYard = {
    ...inventory,
    vehicleCount: 10,
    ...getYardDetails(inventory, null),
    path: null,
  };
  expect(Object.keys(MapYard.from(yard)).sort()).toEqual(
    [
      "source",
      "code",
      "name",
      "city",
      "state",
      "lat",
      "lng",
      "vehicleCount",
      "address",
      "phone",
      "email",
      "path",
      "website",
    ].sort(),
  );
});

test("an empty directory explains how to recover", () => {
  const html = renderToStaticMarkup(
    <YardDirectory yards={[]} selected={null} onSelect={() => {}} />,
  );
  expect(html).toContain(
    "No matching yards. Try another city or state abbreviation.",
  );
  expect(html).not.toContain("<button");
});

test("homepage metadata uses the live count in search and social previews", () => {
  const metadata = homeMetadata(382);
  expect(metadata.title).toEqual({
    absolute: "Search Junkyard Inventory at 382 Salvage Yards | Junkyard Index",
  });
  expect(metadata.description).toContain("382 salvage yards");
  expect(metadata.openGraph?.title).toBe(
    "Search Junkyard Inventory at 382 Salvage Yards",
  );
  expect(metadata.twitter?.title).toBe(
    "Search Junkyard Inventory at 382 Salvage Yards",
  );
  expect(homeMetadata(1234).description).toContain("1,234 salvage yards");
});
