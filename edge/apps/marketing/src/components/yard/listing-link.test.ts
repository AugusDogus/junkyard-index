import { expect, test } from "bun:test";
import { listingLink } from "./listing-link.ts";

test("a row links only to a vehicle listing, not to a yard's search page", () => {
  const detailsUrl = "https://www.pyp.com/inventory/example-1/";

  expect(listingLink({ source: "pyp", detailsUrl })).toBe(detailsUrl);

  for (const vehicle of [
    { source: "bigd", detailsUrl: "https://bigdsalvage.com/inventory/" },
    { source: "budget", detailsUrl: null },
    { source: "vinplus", detailsUrl: "https://vinplus.texnrewards.com/parts/ryans" },
    {
      source: "vinplus",
      detailsUrl: "https://vinplus.texnrewards.com/parts/u-pull-auto-parts-pocatello",
    },
    { source: "byot", detailsUrl: "https://www.byotautoparts.com/locations/waco/inventory/" },
    { source: "pyp", detailsUrl: null },
    { source: "pyp", detailsUrl: "not a url" },
    { source: "pyp", detailsUrl: "ftp://example.test/vehicle" },
  ] as const)
    expect(listingLink(vehicle)).toBeNull();
});
