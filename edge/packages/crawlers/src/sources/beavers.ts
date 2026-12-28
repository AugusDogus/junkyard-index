import { createHollanderStoresSource } from "../platforms/hollanderstores.ts";

export const BEAVERS_SOURCE = createHollanderStoresSource({
  source: "beavers",
  baseUrl: "https://beaversgarage.hollanderstores.com",
  photoVariant: "full",
  detailsUrlMode: "part-search",
  requireVinCheckDigit: false,
  preservePriorPhoto: true,
  minYear: 1985,
  yards: [
    {
      code: "kannapolis",
      tenant: "503",
      name: "Beaver's Car Salvage",
      logo: "BeaversCarSalvage",
      operator: "Beaver's Car Salvage / Beaver's Garage Inc.",
      address: "9455 Smith Road",
      city: "Kannapolis",
      state: "NC",
      postalCode: "28081",
      phone: "704-932-8690",
      email: "sales@beaverscarsalvage.com",
      lat: 35.5465596,
      lng: -80.7017609,
      websiteUrl: "https://www.beaverscarsalvage.com/",
      storeUrl: "https://beaversgarage.hollanderstores.com/",
      minimum: 92,
    },
  ],
});
