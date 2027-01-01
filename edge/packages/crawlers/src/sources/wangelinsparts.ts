import { createYardConnectProSource } from "../platforms/yardconnect-pro.ts";

const ORIGIN = "https://wangelinsparts.com";

export const WANGELINSPARTS_SOURCE = createYardConnectProSource({
  source: "wangelinsparts",
  label: "Wangelin's Auto",
  origin: ORIGIN,
  searchPath: "/inventory-search/",
  partsUrl: "https://www.wangelinsauto.com/car-parts",
  minMakeOptions: 15,
  yards: [
    {
      code: "DAVENPORT",
      name: "Wangelin's Auto",
      operator: "Wangelin's Auto",
      address: "2272 W River Drive",
      city: "Davenport",
      state: "IA",
      stateName: "Iowa",
      postalCode: "52802",
      lat: 41.50912,
      lng: -90.60894,
      websiteUrl: `${ORIGIN}/`,
      phone: "563-214-5062",
      email: "business@wangelinsauto.com",
      initialMinimumCount: 45,
    },
  ],
});
