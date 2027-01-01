import { createYardConnectProSource } from "../platforms/yardconnect-pro.ts";

const ORIGIN = "https://genesismetalrecycling.com";
const PRICES_URL = `${ORIGIN}/parts-list/`;

export const GENESISMETALRECYCLING_SOURCE = createYardConnectProSource({
  source: "genesismetalrecycling",
  label: "Genesis Metal Recycling",
  origin: ORIGIN,
  searchPath: "/inventory-search/",
  partsUrl: PRICES_URL,
  pricesUrl: PRICES_URL,
  minMakeOptions: 15,
  yards: [
    {
      code: "MADISON",
      name: "Genesis Metal Recycling",
      operator: "Genesis Metal Recycling",
      address: "804 Island Drive",
      city: "Madison",
      state: "NC",
      stateName: "North Carolina",
      postalCode: "27025",
      lat: 36.403898,
      lng: -79.986235,
      websiteUrl: `${ORIGIN}/`,
      phone: "336-548-0007",
      email: "pickyourpart@genesismetalrecycling.com",
      initialMinimumCount: 96,
    },
  ],
});
