import { createWpFilterListingSource } from "../platforms/wp-filter-listing.ts";

const ORIGIN = "https://luckyselfserve.com";

export const LUCKYSELFSERVE_SOURCE = createWpFilterListingSource({
  source: "luckyselfserve",
  label: "Lucky's Self Serve",
  origin: ORIGIN,
  pageSize: 30,
  allowedListingHosts: ["luckyselfserve.com", "www.luckyselfserve.com"],
  canonicalListingHost: "luckyselfserve.com",
  allowedImageHosts: ["ik.imagekit.io", "luckyselfserve.com", "www.luckyselfserve.com"],
  requireSpecCells: false,
  preferDataSrcImage: true,
  normalizeColor: true,
  includeSourceMake: true,
  rejectDashPlaceholders: true,
  maxYearMode: "current-plus-1",
  acceptLanguage: "en-US,en;q=0.9",
  yard: {
    code: "grand-rapids",
    name: "Lucky's Self Serve",
    operator: "Lucky's Self Serve",
    address: "1981 Alpine Ave NW",
    city: "Grand Rapids",
    state: "MI",
    postalCode: "49504",
    phone: "616-257-1346",
    email: "info@luckyselfserve.com",
    lat: 42.9982056,
    lng: -85.6886634,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 615,
  },
});
