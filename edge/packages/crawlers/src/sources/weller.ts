import { createWpFilterListingSource } from "../platforms/wp-filter-listing.ts";

const ORIGIN = "https://www.wellerselfserve.com";

export const WELLER_SOURCE = createWpFilterListingSource({
  source: "weller",
  label: "Weller Self Serve",
  origin: ORIGIN,
  pageSize: 10,
  allowedListingHosts: ["www.wellerselfserve.com"],
  allowedImageHosts: ["ik.imagekit.io", "www.wellerselfserve.com"],
  requireSpecCells: true,
  preferDataSrcImage: false,
  normalizeColor: false,
  includeSourceMake: false,
  rejectDashPlaceholders: false,
  maxYearMode: "2100",
  userAgentProfile: "weller-bot",
  yard: {
    code: "wyoming",
    name: "Weller Self Serve",
    operator: "Weller Self Serve",
    address: "2525 Chicago Dr SW",
    city: "Wyoming",
    state: "MI",
    postalCode: "49519",
    phone: "616-257-1360",
    email: null,
    lat: 42.9289316,
    lng: -85.7319365,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 453,
  },
});
