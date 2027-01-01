import { createYardConnectProSource } from "../platforms/yardconnect-pro.ts";

const ORIGIN = "https://upickitaz.com";
const PRICES_URL = `${ORIGIN}/parts-pricelist/`;

export const UPICKITAZ_SOURCE = createYardConnectProSource({
  source: "upickitaz",
  label: "U-Pick-It Arizona",
  origin: ORIGIN,
  searchPath: "yard-website",
  locationParam: "lot",
  partsUrl: PRICES_URL,
  pricesUrl: PRICES_URL,
  minMakeOptions: 15,
  yards: [
    {
      code: "FLAGSTAFF",
      name: "U-Pick-It Arizona - Flagstaff",
      operator: "U-Pick-It Arizona",
      address: "7320 Leupp Road",
      city: "Flagstaff",
      state: "AZ",
      stateName: "Arizona",
      postalCode: "86004",
      lat: 35.243426,
      lng: -111.424013,
      websiteUrl: `${ORIGIN}/search-inventory-flagstaff/`,
      phone: "928-526-5292",
      email: "info@upickitaz.com",
      initialMinimumCount: 260,
      locationParamValue: "Flagstaff",
    },
    {
      code: "PRESCOTT VALLEY",
      name: "U-Pick-It Arizona - Prescott Valley",
      operator: "U-Pick-It Arizona",
      address: "10440 E. Valley Road",
      city: "Prescott Valley",
      state: "AZ",
      stateName: "Arizona",
      postalCode: "86314",
      lat: 34.58435,
      lng: -112.282033,
      websiteUrl: `${ORIGIN}/search-inventory-prescott/`,
      phone: "928-443-1765",
      email: "info@upickitaz.com",
      initialMinimumCount: 533,
      locationParamValue: "Prescott Valley",
    },
  ],
});
