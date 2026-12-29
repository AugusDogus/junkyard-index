import { createHollanderStoresSource } from "../platforms/hollanderstores.ts";

// Verified live 2026-12-29:
// - Storefront: https://thoroldon.hollanderstores.com/VehicleDealerSearch (tenant 2427, logo "Thorold Auto Parts")
// - Ownership & address: 1108 Beaverdams Road, Thorold, ON L2V 3Y7 on VehiclePartDetail/2427/2521154/1/682 and https://thoroldauto.com/contact/
// - Coordinates: OSM building way/178556145 (43.1044773, -79.180971)
// - Floor: floor(913 / 3) = 304 (live unified-engine run: 917 raw, 913 accepted / 4 rejected = 0.44%, 893 CloudFront photos, 0% DB overlap)
export const THOROLDAUTO_SOURCE = createHollanderStoresSource({
  source: "thoroldauto",
  baseUrl: "https://thoroldon.hollanderstores.com",
  photoVariant: "card",
  detailsUrlMode: "show-parts",
  requireVinCheckDigit: true,
  decodeMissingMakes: true,
  preservePriorPhoto: true,
  yards: [
    {
      code: "thorold",
      tenant: "2427",
      name: "Thorold Auto Parts",
      logo: "Thorold Auto Parts",
      operator: "Thorold Automotive Solutions",
      address: "1108 Beaverdams Road",
      city: "Thorold",
      state: "ON",
      postalCode: "L2V 3Y7",
      phone: "905-227-4118",
      email: "info@thoroldauto.com",
      lat: 43.1044773,
      lng: -79.180971,
      websiteUrl: "https://thoroldauto.com/",
      storeUrl: "https://thoroldon.hollanderstores.com/",
      minimum: 304,
    },
  ],
});
