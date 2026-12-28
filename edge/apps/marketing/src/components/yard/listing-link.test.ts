import { expect, test } from "bun:test";
import { listingLink } from "./listing-link.ts";

test("a yard or model page row opens a URG fallback vehicle on its model page with stock guidance", () => {
  expect(
    listingLink({
      source: "calton",
      detailsUrl: " https://caltonautoparts.com/parts/CHRYSLER/TOWN_and__COUNTRY/L03014/2016 ",
      stockNumber: "L03014",
    }),
  ).toEqual({
    href: "https://caltonautoparts.com/parts/CHRYSLER/TOWN_-and_COUNTRY/#L03014",
    label: "View model list",
    explanation: "Opens this yard's model list. Look for stock #L03014 on the page.",
  });

  expect(
    listingLink({
      source: "urgiis",
      detailsUrl: "https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017",
      stockNumber: "UI0212",
    }),
  ).toEqual({
    href: "https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212",
    label: "View model list",
    explanation: "Opens this yard's model list. Look for stock #UI0212 on the page.",
  });
});

test("a verified-200 URG yard and other direct listings keep their direct car URL without fallback note", () => {
  const pypUrl = "https://www.pyp.com/inventory/example-1/";
  expect(listingLink({ source: "pyp", detailsUrl: pypUrl })).toEqual({
    href: pypUrl,
    label: "View inventory",
  });

  const eagleUrl = "https://eagleautopart.com/parts/FORD/FORD_F150_PICKUP/GI7681/2018";
  expect(listingLink({ source: "urgiis", detailsUrl: eagleUrl, stockNumber: "GI7681" })).toEqual({
    href: eagleUrl,
    label: "View inventory",
  });
});

test("a row links only to an inventory destination, not to a yard's search page", () => {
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
